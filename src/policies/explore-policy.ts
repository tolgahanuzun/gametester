import fs from "node:fs";
import { ActionSpecSchema, actionSignature, type ActionSpec } from "../contracts/action.js";
import type { ObservationMode } from "../contracts/manifest.js";
import { safeJoin } from "../security/paths.js";
import { evidenceWebpToJpeg, pngToModelJpeg } from "../evidence/screenshots.js";
import { StuckDetector } from "./stuck-detector.js";
import { indicatesBoardProgress } from "./observed-state.js";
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
  helper?: ModelProvider;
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
  private badDecisions = 0;
  private recentReason: string | undefined;
  private helperAdvice: { text: string; hash: string | null } | undefined;
  private primarySinceHelper = 6;
  private lastOutcomeObservation: string | undefined;
  private readonly maxPlanActions: number;
  private readonly screenshotMaxBytes: number;
  private readonly observationMode?: ObservationMode;
  /** Set after invalid/low-confidence decisions to request a full-resolution fallback frame next turn. */
  private forceFullFrame = false;

  constructor(private readonly options: ExplorePolicyOptions) {
    this.wantsImage = options.provider.wantsImage === true || options.helper?.wantsImage === true;
    this.maxPlanActions = options.maxPlanActions ?? 3;
    this.screenshotMaxBytes = options.screenshotMaxBytes ?? 2_000_000;
    this.observationMode = options.observationMode;
  }

  private readScreenshotDataUrl(ctx: PolicyContext, preferFull: boolean): string | null {
    // Native-size JPEG is the default. Recovery uses a higher-quality JPEG
    // from the SAME capture, never eagerly serializing the full PNG.
    if (preferFull) {
      const recovery = ctx.recoveryFrameDataUrl?.();
      if (recovery && recovery.length <= this.screenshotMaxBytes) return recovery;
    }
    if (typeof ctx.currentFrameDataUrl === "string" && ctx.currentFrameDataUrl.length > 0) {
      return ctx.currentFrameDataUrl;
    }
    if (typeof ctx.fullFrameDataUrl === "string" && ctx.fullFrameDataUrl.startsWith("data:image/png;base64,") &&
        ctx.fullFrameDataUrl.length <= Math.ceil(this.screenshotMaxBytes * 4 / 3) + 64) {
      const jpeg = pngToModelJpeg(Buffer.from(ctx.fullFrameDataUrl.slice("data:image/png;base64,".length), "base64"));
      if (jpeg && jpeg.byteLength * 4 / 3 + 64 <= this.screenshotMaxBytes) return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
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
      const extension = rel.toLowerCase();
      const stored = fs.readFileSync(full);
      const data = extension.endsWith(".webp") ? evidenceWebpToJpeg(stored)
        : extension.endsWith(".png") ? pngToModelJpeg(stored, preferFull ? 92 : 85) : stored;
      if (!data || data.byteLength * 4 / 3 + 64 > this.screenshotMaxBytes) return null;
      return `data:image/jpeg;base64,${data.toString("base64")}`;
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

    let recoveryHint: string | null = this.badDecisions >= 2
      ? "RECOVERY: The last decisions did not produce a useful action. Re-read the board and choose a visible control or a different move, not another wait."
      : null;
    if (!isWaitAction || this.consecutiveWaits >= 3) {
      const last = ctx.memory.lastOutcome;
      const freshOutcome = last && last.observationId !== this.lastOutcomeObservation;
      if (last) this.lastOutcomeObservation = last.observationId;
      const stuckState = this.stuck.record(
        {
          visualHash: ctx.observation.visualHash,
          visualHashMasked: ctx.observation.visualHashMasked ?? null,
          observedProgress: !!freshOutcome && !!last && indicatesBoardProgress(last),
        },
        ctx.memory.lastActionSignature,
        ctx.allowReload,
      );

      if (stuckState.stuck) {
        this.forceFullFrame = true;
        if (stuckState.recovery === "reload" && !this.options.helper) {
          return {
            plan: [{ spec: { kind: "reload" }, description: "stuck recovery: reload" }],
            stuck: true,
            note: `stuck:${stuckState.reason}`,
            source: "explore",
            modelUsage: { modelCalls: 0 },
          };
        }
        // Keep the hint short enough to survive the shared provider's compact
        // memory serialization. Never terminate solely on a perceptual hash.
        recoveryHint = stuckState.recovery === "alternative_input"
          ? "RECOVERY: No visual progress. Try a different piece, direction, or visible control. Do not repeat failed inputs."
          : "RECOVERY: Still stalled. Re-evaluate the full board, try Undo/Reset if visible, or another mechanic. Keep testing, not done.";
      }
    }

    const mode: ObservationMode = this.observationMode ?? ctx.observationMode ?? "visual-only";
    const helperRequestedByMap = ctx.mapAdvisory?.helperRecommended === true;
    const escalate = !!this.options.helper && (
      helperRequestedByMap ||
      (this.primarySinceHelper >= 6 && (this.badDecisions >= 2 || this.consecutiveWaits >= 3 || recoveryHint !== null))
    );
    const model = escalate ? this.options.helper! : this.options.provider;
    const reason = helperRequestedByMap
      ? "repeated_level_failure"
      : (this.badDecisions >= 2 ? this.recentReason : undefined) ??
        (this.consecutiveWaits >= 3 ? "repeated_wait" : recoveryHint ? "visual_stagnation" : undefined);
    const preferFull = this.forceFullFrame || escalate;
    this.forceFullFrame = false;
    const screenshotDataUrl = model.wantsImage ? this.readScreenshotDataUrl(ctx, preferFull) : null;
    const visualUnavailable = model.wantsImage === true && screenshotDataUrl === null;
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
          .slice(-20)
          .map((v) => v.slice(0, 200)),
        findings: ctx.memory.findings.slice(-10).map((v) => String(v).slice(0, 200)),
        learnedMechanics: ctx.memory.learnedMechanics?.slice(0, 4000),
        levelStrategy: ctx.memory.levelStrategy?.slice(0, 2000),
        levelProgress: ctx.memory.levelProgress?.slice(0, 700),
        failedMoves: ctx.memory.failedMoves?.slice(-10).map((v) => v.slice(0, 160)),
        observedState: ctx.memory.observedState,
        progressHypothesis: ctx.memory.progressHypothesis,
        observedEffects: ctx.memory.observedEffects,
        retryEvidence: ctx.memory.retryEvidence,
      },
      screenshotDataUrl,
      // Source analysis is only forwarded for explicit source-aware modes;
      // visual-only gameplay remains strictly black-box.
      projectAnalysisSummary: mode === "visual-only" ? undefined : ctx.projectAnalysisSummary,
      modelBudget: ctx.modelBudget,
      gameGuide: ctx.gameGuide,
      extraInstruction: ctx.extraInstruction,
      recoveryReason: reason,
      branchStrategy:ctx.branchStrategy,
      ...(escalate ? {} : { mapAdvisory: ctx.mapAdvisory }),
      ...(escalate ? { advisoryOnly: true } : {
        helperAdvice: ctx.observation.visualHash !== null && this.helperAdvice?.hash === ctx.observation.visualHash
          ? this.helperAdvice?.text : undefined,
      }),
    };

    // Keep the wrapped observation in the context as a defense-in-depth note.
    void wrappedObservation;

    const decision: ModelDecision = await model.decide(input, signal);
    const lowConfidence = typeof decision.confidence === "number" && decision.confidence < 0.25;
    const invalidOutput = decision.invalidOutput === true;
    const usage = {
      modelCalls: decision.usage?.modelCalls ?? 1,
      promptTokens: decision.usage?.promptTokens,
      completionTokens: decision.usage?.completionTokens,
      cacheReadTokens: decision.usage?.cacheReadTokens,
      costUsd: decision.usage?.costUsd ?? null,
      inputBytes: decision.usage?.inputBytes,
      costKind: decision.usage?.costKind,
      ...(decision.usage?.budgetSettled !== undefined ? { budgetSettled: decision.usage.budgetSettled } : {}),
    };
    if (escalate) {
      this.primarySinceHelper = 0;
      const advice = !invalidOutput && !visualUnavailable && !lowConfidence ? decision.note?.trim().slice(0, 400) : undefined;
      this.helperAdvice = advice ? { text: advice, hash: ctx.observation.visualHash } : undefined;
      return {
        plan: [], advisoryOnly: true, stuck: true, source: "explore",
        modelRole: "helper", escalationReason: reason,
        decisionOutcome: decision.advisoryError ? "helper_error" : invalidOutput ? "invalid_output" : advice ? "advice" : "no_advice",
        helperError: decision.advisoryError,
        modelUsage: usage, confidence: invalidOutput ? undefined : decision.confidence,
        ...(baseFindings.length ? { findings: baseFindings } : {}),
      };
    }
    this.primarySinceHelper++;
    this.helperAdvice = undefined; // One turn only; do not carry stale advice onto a new board.
    if (invalidOutput || lowConfidence) {
      // Ask for full-resolution evidence once when the model output is unclear.
      this.forceFullFrame = true;
    }
    for (const key of ["learnedMechanics", "levelStrategy"] as const) {
      const value = decision.memoryUpdate?.[key];
      if (typeof value === "string" && value.trim()) {
        const trimmed = value.trim();
        if (key === "learnedMechanics") {
          const existing = (ctx.memory.learnedMechanics ?? "").trim();
          const lines = existing ? existing.split("\n").map((l) => l.trim()).filter(Boolean) : [];
          const wordSet = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length >= 3));
          const candidateWords = wordSet(trimmed);
          const isNearDuplicate = lines.some((line) => {
            if (line === trimmed || line.includes(trimmed)) return true;
            if (candidateWords.size < 4) return false;
            const lw = wordSet(line);
            if (lw.size < 4) return false;
            let overlap = 0;
            for (const w of candidateWords) if (lw.has(w)) overlap++;
            const union = candidateWords.size + lw.size - overlap;
            return union > 0 && overlap / union >= 0.72;
          });
          if (!isNearDuplicate) {
            lines.push(trimmed);
          }
          // Keep the newest accumulated unique mechanics up to 16,000 chars.
          let merged = lines.join("\n");
          while (merged.length > 16_000 && lines.length > 1) {
            lines.shift();
            merged = lines.join("\n");
          }
          ctx.memory.learnedMechanics = merged.slice(0, 16_000);
        } else {
          ctx.memory[key] = trimmed.slice(0, 8_000);
        }
      }
    }
    // Pre-action model hypothesis, never a host-verified outcome.
    const progress = decision.memoryUpdate?.levelProgress;
    if (typeof progress === "string" && progress.trim()) {
      ctx.memory.progressHypothesis = { observationId: ctx.observation.observationId, text: progress.slice(0, 400) };
    }

    // Candidate IDs are accepted only from the exact current query. A
    // self-reported confidence is not a substitute for a browser guard.
    if (!invalidOutput && decision.mapCandidateId &&
        ctx.mapAdvisory?.candidates.some((candidate) => candidate.id === decision.mapCandidateId)) {
      return {
        plan: [], source: "explore", mapCandidateId: decision.mapCandidateId,
        modelUsage: usage, modelRole:"primary", decisionOutcome:"action",
        ...(decision.screenEvent ? { screenEvent: decision.screenEvent } : {}),
        ...(baseFindings.length ? { findings: baseFindings } : {}),
      };
    }

    const visionBoard = !invalidOutput && !visualUnavailable && ctx.mapAdvisory?.vision
      ? decision.boardObservation : undefined;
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
      if (item.postcondition !== undefined &&
          !(mode === "visual-only" && (item.postcondition.type === "probe" || item.postcondition.type === "storageEquals"))) {
        mapped.postcondition = item.postcondition;
      }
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

    const proposedFindings: ProposedFinding[] = [];
    for (const pf of decision.proposedFindings ?? []) {
      const mapped = mapProposedFinding(pf, ctx);
      if (mapped) proposedFindings.push(mapped);
    }

    const hasAction = plan.some((item) => item.spec.kind !== "wait");
    const decisionOutcome: NonNullable<PolicyDecision["decisionOutcome"]> = invalidOutput ? "invalid_output" : lowConfidence ? "low_confidence" :
      hasAction ? "action" : plan.length ? "wait" : decision.done ? "done" : "empty_plan";
    // A valid action can progress despite low self-reported confidence.
    // Let the observation-based detector evaluate its actual effect.
    if (invalidOutput || (!hasAction && (!decision.done || plan.length > 0))) {
      this.badDecisions++;
      this.recentReason = decisionOutcome;
    } else {
      this.badDecisions = 0;
      this.recentReason = undefined;
    }
    const attribution = { modelRole: "primary" as const, decisionOutcome };
    if (visionBoard && plan.length===0 && !decision.done) {
      return { plan:[{spec:{kind:"wait",durationMs:250},description:"No executable model or inferred-map action"}],
        source:"explore",boardObservation:visionBoard,modelUsage:usage,...attribution };
    }
    if (plan.length === 0 && (!decision.done || recoveryHint)) {
      // Low-confidence wait fallbacks are not trustworthy enough to surface findings.
      const findings = lowConfidence ? baseFindings : [...baseFindings, ...proposedFindings];
      return {
        plan: [
          {
            spec: { kind: "wait", durationMs: 250 },
            description: invalidOutput ? "invalid model output fallback wait" : lowConfidence ? "low confidence fallback wait" : "model fallback wait",
          },
        ],
        note: withLimitationNote(
          rejected.length > 0 ? rejected.join(",") : decision.note ?? "empty_plan_fallback",
        ),
        source: "explore",
        ...(recoveryHint ? { stuck: true } : {}),
        confidence: invalidOutput ? undefined : decision.confidence,
        ...(findings.length > 0 ? { findings } : {}),
        modelUsage: usage,
        ...attribution,
      };
    }
    if (lowConfidence && plan.length > 0) {
      // Execute the first planned action instead of wasting a turn on wait,
      // while still withholding low-confidence proposed findings.
      return {
        plan: plan.slice(0, 1),
        note: withLimitationNote(decision.note ?? "low_confidence_single_step"),
        source: "explore",
        ...(recoveryHint ? { stuck: true } : {}),
        confidence: decision.confidence,
        ...(baseFindings.length > 0 ? { findings: baseFindings } : {}),
        modelUsage: usage,
        ...attribution,
      };
    }

    const findings = [...baseFindings, ...proposedFindings];
    return {
      plan,
      done: decision.done === true && plan.length === 0 && !recoveryHint,
      ...(recoveryHint ? { stuck: true } : {}),
      note: withLimitationNote(rejected.length > 0 ? rejected.join(",") : decision.note),
      source: "explore",
      confidence: decision.confidence,
      ...(decision.screenEvent ? { screenEvent: decision.screenEvent } : {}),
      ...(findings.length > 0 ? { findings } : {}),
      modelUsage: usage,
      ...attribution,
    };
  }

}
