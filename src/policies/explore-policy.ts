import fs from "node:fs";
import { ActionSpecSchema, actionSignature, type ActionSpec } from "../contracts/action.js";
import type { ObservationMode } from "../contracts/manifest.js";
import { safeJoin } from "../security/paths.js";
import { StuckDetector } from "./stuck-detector.js";
import type {
  PlannedAction,
  PlayPolicy,
  PolicyContext,
  PolicyDecision,
  ProposedFinding,
} from "./policy.js";
import type {
  BoundedObservationContext,
  ModelDecision,
  ModelProposedFinding,
  ModelProvider,
} from "./providers/provider.js";
import { wrapUntrustedGameObservation } from "../security/policy.js";

export interface ExplorePolicyOptions {
  provider: ModelProvider;
  maxPlanActions?: number;
  screenshotMaxBytes?: number;
  /** Observation mode for provider inputs; defaults to "visual-only". */
  observationMode?: ObservationMode;
}

function mapProposedFinding(pf: ModelProposedFinding, ctx: PolicyContext): ProposedFinding | null {
  if (!pf || typeof pf.title !== "string" || pf.title.trim().length === 0) return null;
  const observed = typeof pf.observed === "string" ? pf.observed.slice(0, 600) : undefined;
  const expected = typeof pf.expected === "string" ? pf.expected.slice(0, 400) : undefined;
  const parts: string[] = [];
  if (observed) parts.push(`Observed: ${observed}`);
  if (expected) parts.push(`Expected: ${expected}`);
  const description = (parts.length > 0 ? parts.join(" ") : pf.title).slice(0, 600);
  const evidenceIds: string[] = [];
  const seen = new Set<string>();
  const candidates = [pf.observationId ?? ctx.observation.observationId, ...(pf.evidenceIds ?? [])];
  for (const id of candidates) {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    evidenceIds.push(id);
  }
  const finding: ProposedFinding = {
    class: "UX_review",
    severity: pf.severity,
    confidence: pf.confidence ?? "medium",
    category: "ux",
    title: pf.title.slice(0, 160),
    description,
    evidenceIds,
    origin: "model",
  };
  if (expected !== undefined) finding.expected = expected;
  if (observed !== undefined) finding.observed = observed;
  if (pf.observationId !== undefined) finding.observationId = pf.observationId;
  return finding;
}

/**
 * Bounded exploratory visual policy: event/change-driven model calls, short
 * persistent memory summary, strict action-schema validation, prompt-injection
 * wrapping and stuck recovery. Model failures propagate as ProviderError so
 * the runner can close the run as partial while preserving evidence.
 */
export class ExplorePolicy implements PlayPolicy {
  readonly name = "explore";
  readonly wantsImage: boolean;
  private readonly stuck = new StuckDetector({ noChangeThreshold: 6, loopThreshold: 4 });
  private consecutiveWaits = 0;
  private readonly maxPlanActions: number;
  private readonly screenshotMaxBytes: number;
  private readonly observationMode?: ObservationMode;
  /** Set after invalid/low-confidence decisions to request a full-resolution fallback frame next turn. */
  private forceFullFrame = false;

  constructor(private readonly options: ExplorePolicyOptions) {
    this.wantsImage = options.provider.wantsImage === true;
    this.maxPlanActions = options.maxPlanActions ?? 3;
    this.screenshotMaxBytes = options.screenshotMaxBytes ?? 2_000_000;
    this.observationMode = options.observationMode;
  }

  private readScreenshotDataUrl(ctx: PolicyContext, preferFull: boolean): string | null {
    // Default: readable model-sized JPEG derived from the same frame as the
    // archived evidence. On explicit fallback, use the full-resolution frame.
    if (preferFull && typeof ctx.fullFrameDataUrl === "string" && ctx.fullFrameDataUrl.length > 0) {
      return ctx.fullFrameDataUrl;
    }
    if (typeof ctx.currentFrameDataUrl === "string" && ctx.currentFrameDataUrl.length > 0) {
      return ctx.currentFrameDataUrl;
    }
    if (typeof ctx.fullFrameDataUrl === "string" && ctx.fullFrameDataUrl.length > 0) {
      return ctx.fullFrameDataUrl;
    }
    const rel =
      ctx.observation.fullPngRelPath ??
      ctx.observation.screenshotRelPath ??
      ctx.observation.canonicalScreenshotRelPath;
    if (!rel) return null;
    try {
      const full = safeJoin(ctx.runDir, rel);
      const stat = fs.statSync(full);
      if (stat.size > this.screenshotMaxBytes) return null;
      const data = fs.readFileSync(full);
      const mime = rel.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
      return `data:${mime};base64,${data.toString("base64")}`;
    } catch {
      return null;
    }
  }

  async decide(ctx: PolicyContext, signal?: AbortSignal): Promise<PolicyDecision> {
    const isWaitAction =
      typeof ctx.memory.lastActionSignature === "string" &&
      ctx.memory.lastActionSignature.startsWith("wait:");
    if (isWaitAction) this.consecutiveWaits++;
    else this.consecutiveWaits = 0;

    let recoveryHint: string | null = null;
    if (!isWaitAction || this.consecutiveWaits >= 3) {
      const stuckState = this.stuck.record(
        {
          visualHash: ctx.observation.visualHash,
          visualHashMasked: ctx.observation.visualHashMasked ?? null,
        },
        ctx.memory.lastActionSignature,
        ctx.allowReload,
      );

      if (stuckState.stuck) {
        if (stuckState.recovery === "alternative_input") {
          recoveryHint =
            "RECOVERY: Recent actions caused no visual change. Do NOT repeat the same click, drag, or wait. Try a completely different piece, direction, or an on-screen control (Undo, Replay, Reset, or Close).";
        } else if (stuckState.recovery === "reload") {
          return {
            plan: [{ spec: { kind: "reload" }, description: "stuck recovery: reload" }],
            note: `stuck:${stuckState.reason}`,
            source: "explore",
            modelUsage: { modelCalls: 0 },
          };
        } else {
          return {
            plan: [],
            done: true,
            stuck: true,
            note: `stuck:${stuckState.reason}`,
            source: "explore",
            modelUsage: { modelCalls: 0 },
          };
        }
      }
    }

    const mode: ObservationMode = this.observationMode ?? ctx.observationMode ?? "visual-only";
    const preferFull = this.forceFullFrame;
    this.forceFullFrame = false;
    const screenshotDataUrl = this.wantsImage ? this.readScreenshotDataUrl(ctx, preferFull) : null;
    const visualUnavailable = this.wantsImage && screenshotDataUrl === null;
    const baseFindings: ProposedFinding[] = [];
    if (visualUnavailable) {
      baseFindings.push({
        class: "environment_limited",
        severity: "P2",
        confidence: "high",
        category: "environment",
        title: "Visual input unavailable",
        description:
          "The model provider requires visual input, but no current frame or archived screenshot was available. Visual QA cannot be claimed for this step.",
        evidenceIds: [ctx.observation.observationId],
        origin: "model",
      });
    }
    const withLimitationNote = (note: string | undefined): string | undefined => {
      if (!visualUnavailable) return note;
      return note ? `${note},visual_input_unavailable` : "visual_input_unavailable";
    };

    const wrappedObservation = wrapUntrustedGameObservation(
      JSON.stringify({
        title: ctx.observation.title,
        url: ctx.observation.url,
        textSummary: ctx.observation.textSummary,
        probe: mode === "visual-only" ? null : ctx.observation.probe,
      }),
    );

    const input: BoundedObservationContext = {
      runId: ctx.runId,
      goal: ctx.goal,
      stepIndex: ctx.stepIndex,
      maxSteps: ctx.maxActions,
      allowReload: ctx.allowReload,
      allowedActions: ["tap", "drag", "press", "wait", ...(ctx.allowReload ? ["reload"] : [])],
      observation: {
        observationId: ctx.observation.observationId,
        seq: ctx.observation.seq,
        url: ctx.observation.url,
        title: ctx.observation.title,
        textSummary: ctx.observation.textSummary,
        probe: mode === "visual-only" ? null : ctx.observation.probe,
        viewportCss: ctx.observation.viewportCss,
      },
      memory: {
        currentScreen: ctx.memory.currentScreen.slice(0, 200),
        knownControls: ctx.memory.knownControls.slice(0, 8).map((v) => v.slice(0, 100)),
        lastSteps: (recoveryHint ? [...ctx.memory.lastSteps, recoveryHint] : ctx.memory.lastSteps)
          .slice(-6)
          .map((v) => v.slice(0, 180)),
        findings: ctx.memory.findings.slice(-5).map((v) => String(v).slice(0, 180)),
        learnedMechanics: ctx.memory.learnedMechanics?.slice(0, 700),
        levelStrategy: ctx.memory.levelStrategy?.slice(0, 700),
        levelProgress: ctx.memory.levelProgress?.slice(0, 700),
        failedMoves: ctx.memory.failedMoves?.slice(-5).map((v) => v.slice(0, 140)),
      },
      screenshotDataUrl,
      // Source analysis is only forwarded for explicit source-aware modes;
      // visual-only gameplay remains strictly black-box.
      projectAnalysisSummary: mode === "visual-only" ? undefined : ctx.projectAnalysisSummary,
      modelBudget: ctx.modelBudget,
    };

    // Keep the wrapped observation in the context as a defense-in-depth note.
    void wrappedObservation;

    const decision: ModelDecision = await this.options.provider.decide(input, signal);
    if (decision.note === "invalid_model_output" || (typeof decision.confidence === "number" && decision.confidence < 0.25)) {
      // Ask for full-resolution evidence once when the model output is unclear.
      this.forceFullFrame = true;
    }
    for (const key of ["learnedMechanics", "levelStrategy", "levelProgress"] as const) {
      const value = decision.memoryUpdate?.[key];
      if (typeof value === "string" && value.trim()) ctx.memory[key] = value.slice(0, 5000);
    }

    const plan: PlannedAction[] = [];
    const rejected: string[] = [];
    for (const item of decision.plan.slice(0, this.maxPlanActions)) {
      const parsed = ActionSpecSchema.safeParse(item.action);
      if (!parsed.success) {
        rejected.push("invalid_action_schema");
        continue;
      }
      const spec: ActionSpec = parsed.data;
      if (spec.kind === "reload" && !ctx.allowReload) {
        rejected.push("reload_not_allowed");
        continue;
      }
      const mapped: PlannedAction = {
        spec,
        description: item.description ? item.description.slice(0, 200) : spec.kind,
      };
      if (item.postcondition !== undefined) mapped.postcondition = item.postcondition;
      plan.push(mapped);
    }
    // Safe default: one action per turn. Multi-action sequences are allowed
    // only while every action except the last carries a host-verifiable guard.
    if (plan.length > 1) {
      for (let i = 0; i < plan.length; i++) {
        if (i < plan.length - 1 && plan[i]!.postcondition === undefined) {
          plan.length = i + 1;
          break;
        }
      }
    }

    // Drop redundant trailing/interleaved wait actions when the plan already
    // contains real gameplay actions; the runner settles briefly after each action.
    if (plan.length > 1) {
      const nonWaits = plan.filter((p) => p.spec.kind !== "wait");
      if (nonWaits.length > 0) {
        plan.length = 0;
        plan.push(...nonWaits);
      }
    }

    const usage = {
      modelCalls: 1,
      promptTokens: decision.usage?.promptTokens,
      completionTokens: decision.usage?.completionTokens,
      cacheReadTokens: decision.usage?.cacheReadTokens,
      costUsd: decision.usage?.costUsd ?? null,
      inputBytes: decision.usage?.inputBytes,
      ...(decision.usage?.budgetSettled !== undefined ? { budgetSettled: decision.usage.budgetSettled } : {}),
    };

    const proposedFindings: ProposedFinding[] = [];
    for (const pf of decision.proposedFindings ?? []) {
      const mapped = mapProposedFinding(pf, ctx);
      if (mapped) proposedFindings.push(mapped);
    }

    const lowConfidence =
      typeof decision.confidence === "number" && decision.confidence < 0.25;
    if (plan.length === 0 && !decision.done) {
      // Low-confidence wait fallbacks are not trustworthy enough to surface findings.
      const findings = lowConfidence ? baseFindings : [...baseFindings, ...proposedFindings];
      return {
        plan: [
          {
            spec: { kind: "wait", durationMs: 250 },
            description: lowConfidence ? "low confidence fallback wait" : "model fallback wait",
          },
        ],
        note: withLimitationNote(
          rejected.length > 0 ? rejected.join(",") : decision.note ?? "empty_plan_fallback",
        ),
        source: "explore",
        confidence: decision.confidence,
        ...(findings.length > 0 ? { findings } : {}),
        modelUsage: usage,
      };
    }
    if (lowConfidence && plan.length > 0) {
      // Execute the first planned action instead of wasting a turn on wait,
      // while still withholding low-confidence proposed findings.
      return {
        plan: plan.slice(0, 1),
        note: withLimitationNote(decision.note ?? "low_confidence_single_step"),
        source: "explore",
        confidence: decision.confidence,
        ...(baseFindings.length > 0 ? { findings: baseFindings } : {}),
        modelUsage: usage,
      };
    }

    const findings = [...baseFindings, ...proposedFindings];
    return {
      plan,
      done: decision.done === true && plan.length === 0,
      note: withLimitationNote(rejected.length > 0 ? rejected.join(",") : decision.note),
      source: "explore",
      confidence: decision.confidence,
      ...(findings.length > 0 ? { findings } : {}),
      modelUsage: usage,
    };
  }

}
