import type { Finding, Severity } from "../contracts/finding.js";
import { severityRank } from "../contracts/finding.js";
import type { Manifest, Preset, Profile, Scenario } from "../contracts/manifest.js";
import type { Run } from "../contracts/run.js";

export interface PerfSummary {
  samples: number;
  rafP50Ms: number | null;
  rafP95Ms: number | null;
  rafP99Ms: number | null;
  longTasks: number;
  webglContextLost: number;
  jsHeapBytesMax: number | null;
}

interface ModelRoleMetrics {
  provider: string;
  model: string | null;
  thinkingLevel: string;
  calls: number;
  attempts: number;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ReportMetrics {
  modelRoles?: { primary: ModelRoleMetrics; helper?: ModelRoleMetrics; escalations: Record<string, number> };
  gameGuideApplied?: boolean;
  elapsedWallMs: number;
  clockMode?: "real-time" | "learning-paused";
  /** Measured host duration spent with the local browser game clock paused. */
  gameClockPausedMs?: number;
  actionsCount: number;
  modelCallsCount: number;
  intelligence?: {
    mode:string; mapVersion:string; knowledgeRevision:number; strategy:string; learningError:boolean;
    mapLookups:number; mappedActions:number; verifiedTransitions:number; guardMisses:number;
    learnedReorders:number; visualFallbacks:number; inferredActions:number; checkpointLevel?:string;
  };
  decisionCount?: number;
  attemptCount?: number;
  artifactBytes: number;
  observations: number;
  consoleEvents: number;
  consoleErrors: number;
  pageErrors: number;
  networkNon2xx: number;
  networkFailed: number;
  networkBlockedByPolicy: number;
  screenshotsSaved: number;
  screenshotsDropped: number;
  postconditionChecks: number;
  postconditionFailures: number;
  findingsBySeverity: Record<Severity, number>;
  findingsByClass: Record<string, number>;
  perf: PerfSummary | null;
  modelProvider: string | null;
  modelTokens: {
    prompt: number;
    completion: number;
    costUsd: number | null;
    cacheRead?: number;
    costKind?: "actual" | "estimate" | "unknown" | "zero";
    actualCostUsd?: number | null;
    estimatedCostUsd?: number | null;
    unknownCost?: boolean;
    /** In-flight hard-cap reservations not yet settled. */
    reservedCostUsd?: number;
    /** Failed/unsettled attempt reservations retained as possible spend. */
    unresolvedCostUsd?: number;
  } | null;
  budgetLimits: {
    maxWallMs: number;
    maxActions: number;
    maxModelCalls: number;
    maxModelAttempts?: number | null;
    maxCostUsd?: number | null;
    maxArtifactBytes: number;
    maxIdleMs: number;
  };
  modelConfig?: {
    provider: string;
    model: string | null;
    source: string;
    language: string;
    externalTransferConsent: boolean;
    thinkingLevel?: string;
  } | null;
  transitionVerification?: string | null;
}

export interface ReportInput {
  run: Run;
  manifest: Manifest;
  scenario: Scenario;
  profile: Profile;
  preset: Preset;
  findings: Finding[];
  metrics: ReportMetrics;
  buildDigest: string | null;
  targetType: string;
  targetUrlRedacted: string;
  generatedAt: string;
  toolVersion: string;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function findingBlock(f: Finding): string {
  const lines = [
    `### [${f.severity}] [${f.class}] ${f.title}`,
    "",
    `- **ID:** \`${f.findingId}\``,
    `- **Class:** ${f.class} | **Severity:** ${f.severity} | **Confidence:** ${f.confidence} | **Category:** ${f.category}`,
    `- **Description:** ${f.description}`,
    `- **Evidence:** ${f.evidenceIds.length > 0 ? f.evidenceIds.map((e) => `\`${e}\``).join(", ") : "(no evidence — hypothesis)"}`,
  ];
  if (f.reproduction) lines.push(`- **Reproduction:** ${f.reproduction}`);
  if (f.validationNote) lines.push(`- **Validation note:** ${f.validationNote}`);
  return lines.join("\n");
}

/** Standard six-section report. */
export function renderReport(input: ReportInput): string {
  const { run, scenario, profile, preset, findings, metrics } = input;
  const sorted = [...findings].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity) || a.createdAt.localeCompare(b.createdAt),
  );
  const severityOrder: Severity[] = ["P0", "P1", "P2", "P3"];
  const technical = sorted.filter((f) => f.category === "technical");
  const ux = sorted.filter((f) => f.category === "ux" || f.class === "UX_review");
  const open = sorted.filter((f) =>
    ["not_reproduced", "hypothesis", "environment_limited", "harness_error"].includes(f.class),
  );

  const lines: string[] = [];
  lines.push(`# AI Game Playtest Report — ${run.runId}`);
  lines.push("");
  lines.push(`Generated at: ${input.generatedAt} | Tool: gameplay-qa v${input.toolVersion}`);
  lines.push("");

  lines.push("## 1. Status / Build / Profile");
  lines.push("");
  lines.push(`- **Project / Scenario / Target:** ${run.projectId} / ${scenario.id} / ${run.targetId}`);
  lines.push(`- **Mode:** ${run.mode} | **State:** ${run.state} | **Verdict:** ${run.verdict ?? "null"} | **StopReason:** ${run.stopReason ?? "null"} | **Goal verification:** ${run.goalVerification ?? "legacy/unknown"}`);
  lines.push(`- **Run ID:** \`${run.runId}\` | **Batch:** \`${run.batchId}\``);
  lines.push(`- **Profile:** ${profile.id} — ${profile.viewport.width}×${profile.viewport.height} CSS px, DPR ${profile.deviceScaleFactor}, isMobile=${profile.isMobile}, hasTouch=${profile.hasTouch}`);
  if (profile.isMobile || profile.hasTouch) {
    lines.push("- **Emulation note:** Results are from **Chromium mobile emulation**; this is not evidence from a physical Android/iOS device, Safari, or real-device GPU/audio.");
  }
  lines.push(`- **Target:** ${input.targetType} — ${input.targetUrlRedacted}`);
  lines.push(`- **Build:** ${input.buildDigest ? `SHA-256 \`${input.buildDigest}\`` : "no recorded build manifest (remote URL)"}`);
  lines.push(`- **Preset:** ${preset.id} (maxWallMs=${preset.maxWallMs}, maxActions=${preset.maxActions}, maxModelCalls=${preset.maxModelCalls}, maxModelAttempts=${preset.maxModelAttempts ?? preset.maxModelCalls}, maxCostUsd=${preset.maxCostUsd ?? "unset"}, maxArtifactBytes=${preset.maxArtifactBytes}, maxIdleMs=${preset.maxIdleMs})`);
  if (metrics.modelConfig) {
    lines.push(`- **Frozen model config:** provider=${metrics.modelConfig.provider}, model=${metrics.modelConfig.model ?? "-"}, source=${metrics.modelConfig.source}, language=${metrics.modelConfig.language}, externalTransferConsent=${metrics.modelConfig.externalTransferConsent}, requested effort=${metrics.modelConfig.thinkingLevel ?? "default (provider)"}`);
  }
  if (metrics.modelRoles) {
    for (const role of ["primary", "helper"] as const) {
      const m = metrics.modelRoles[role];
      if (m) lines.push(`- **${role} (this session):** ${m.provider}/${m.model ?? "-"}; requested effort: ${m.thinkingLevel}; ${m.calls} decisions, ${m.attempts} attempts, ${formatDuration(m.durationMs)}, ${m.promptTokens}/${m.completionTokens} input/output tokens.`);
    }
    const reasons = Object.entries(metrics.modelRoles.escalations).map(([reason, count]) => `${reason}: ${count}`);
    if (reasons.length) lines.push(`- **Helper escalations:** ${reasons.join(", ")}`);
  }
  if (metrics.intelligence) {
    const m = metrics.intelligence;
    lines.push(`- **Learning Engine:** ${m.mode}/${m.strategy}; map ${m.mapVersion.slice(0,12)}, knowledge revision ${m.knowledgeRevision}; ${m.verifiedTransitions}/${m.mappedActions} verified transitions, ${m.guardMisses} guard misses, ${m.inferredActions} unverified vision steps, ${m.learnedReorders} learned reorders.`);
    if (m.learningError) lines.push("- **Learning evidence:** some records could not be saved.");
  }
  if (metrics.gameGuideApplied) lines.push("- **Project guide:** frozen at enqueue and used as gameplay context.");
  const usageBits = [
    `**Actions:** ${metrics.actionsCount}`,
    `**Model calls:** ${metrics.modelCallsCount}`,
  ];
  if (metrics.decisionCount !== undefined) usageBits.push(`**Decisions:** ${metrics.decisionCount}`);
  if (metrics.attemptCount !== undefined) usageBits.push(`**HTTP attempts:** ${metrics.attemptCount}`);
  lines.push(`- **Duration:** ${formatDuration(metrics.elapsedWallMs)} | ${usageBits.join(" | ")}`);
  if (preset.pauseGameClockDuringDecision) {
    lines.push(`- **Clock mode: LEARNING ONLY (not real-time QA).** Browser timers paused during decisions; host paused duration: ${metrics.gameClockPausedMs === undefined ? "unknown" : formatDuration(metrics.gameClockPausedMs)}. The wall-time limit remained real. Timer/latency behavior must be tested separately in real-time mode.`);
  } else {
    lines.push("- **Clock mode:** no inference pause (recorded replay timing may still use the replay clock).");
  }
  lines.push(`- **Started / Finished:** ${run.startedAt ?? "-"} / ${run.finishedAt ?? "-"}`);
  if (run.errorMessage) lines.push(`- **Error:** ${run.errorMessage}`);
  lines.push("");

  lines.push("## 2. Scope");
  lines.push("");
  lines.push(`- **Goal:** ${scenario.goal ?? "(not defined)"}`);
  lines.push(`- **Policy:** ${run.mode}${metrics.modelProvider ? ` (provider: ${metrics.modelProvider})` : ""}`);
  lines.push(`- **Observation mode:** ${scenario.observationMode}`);
  if (scenario.terminalPostcondition) {
    lines.push(`- **Terminal goal verifier:** ${JSON.stringify(scenario.terminalPostcondition)}`);
  }
  if (metrics.transitionVerification) {
    lines.push(`- **Terminal transition check:** ${metrics.transitionVerification}`);
  }
  lines.push(`- **Reload allowed:** ${scenario.allowReload ? "yes" : "no"}`);
  lines.push(`- **Observations:** ${metrics.observations} observation(s) | **Postcondition checks:** ${metrics.postconditionChecks} (failed: ${metrics.postconditionFailures})`);
  lines.push(`- **Evidence:** ${metrics.screenshotsSaved} saved screenshots (dropped: ${metrics.screenshotsDropped}), total artifacts ${formatBytes(metrics.artifactBytes)}`);
  lines.push("- **Surface:** Declarative actions only (tap, drag, press, wait, reload if allowed); no arbitrary shell/CDP/evaluate/URL navigation.");
  lines.push("");

  lines.push("## 3. P0–P3 Findings");
  lines.push("");
  lines.push(
    `Summary: ${severityOrder.map((s) => `${s}=${metrics.findingsBySeverity[s]}`).join(" | ")}`,
  );
  lines.push("");
  if (sorted.length === 0) {
    lines.push("No confirmed or observed findings in this run.");
    lines.push("");
  } else {
    for (const f of sorted) {
      lines.push(findingBlock(f));
      lines.push("");
    }
  }

  lines.push("## 4. Technical Metrics vs UX Separation");
  lines.push("");
  lines.push("### Technical metrics");
  lines.push("");
  lines.push(`- Console events: ${metrics.consoleEvents} (error: ${metrics.consoleErrors})`);
  lines.push(`- Page error: ${metrics.pageErrors}`);
  lines.push(`- Network non-2xx: ${metrics.networkNon2xx} | failed requests: ${metrics.networkFailed} | blocked by policy: ${metrics.networkBlockedByPolicy}`);
  lines.push("- Third-party requests blocked by policy are not counted as game bugs.");
  if (metrics.perf) {
    lines.push(
      `- Perf (${metrics.perf.samples} samples): rAF p50=${metrics.perf.rafP50Ms ?? "-"} ms, p95=${metrics.perf.rafP95Ms ?? "-"} ms, p99=${metrics.perf.rafP99Ms ?? "-"} ms; longTask=${metrics.perf.longTasks}; webglContextLost=${metrics.perf.webglContextLost}; max JS heap=${metrics.perf.jsHeapBytesMax ?? "-"} B`,
    );
  } else {
    lines.push("- Perf sampling was disabled for this run.");
  }
  if (metrics.modelTokens) {
    const mt = metrics.modelTokens;
    const costDetail = mt.costKind === "actual"
      ? `actual=${mt.actualCostUsd ?? mt.costUsd}`
      : mt.costKind === "estimate"
        ? `estimated=${mt.estimatedCostUsd ?? mt.costUsd}`
        : mt.costKind === "zero"
          ? "zero (no external call)"
          : "unknown (null; not $0)";
    const costAccounting = [
      `reservedCostUsd=${mt.reservedCostUsd ?? 0}`,
      `unresolvedCostUsd=${mt.unresolvedCostUsd ?? 0}`,
      `unknownCost=${mt.unknownCost === true}`,
    ].join(", ");
    lines.push(`- Model usage: prompt=${mt.prompt} tokens, completion=${mt.completion} tokens, cacheRead=${mt.cacheRead ?? 0} tokens, costUsd=${mt.costUsd === null ? "unknown (null)" : mt.costUsd} (${costDetail}; ${costAccounting})`);
  }
  if (metrics.decisionCount !== undefined || metrics.attemptCount !== undefined) {
    lines.push(`- Model budget accounting: decisions=${metrics.decisionCount ?? 0}, httpAttempts=${metrics.attemptCount ?? 0}`);
  }
  lines.push("");
  lines.push("### Technical findings");
  lines.push("");
  if (technical.length === 0) lines.push("- None.");
  else for (const f of technical) lines.push(`- \`${f.findingId}\` [${f.severity}][${f.class}] ${f.title}`);
  lines.push("");
  lines.push("### UX / visual findings");
  lines.push("");
  if (ux.length === 0) lines.push("- None.");
  else for (const f of ux) lines.push(`- \`${f.findingId}\` [${f.severity}][${f.class}] ${f.title}`);
  lines.push("");

  lines.push("## 5. Open Items");
  lines.push("");
  if (open.length === 0) lines.push("No open items or unsupported claims.");
  else for (const f of open) lines.push(`- \`${f.findingId}\` [${f.class}] ${f.title} — ${f.description}`);
  lines.push("");

  lines.push("## 6. Limitations");
  lines.push("");
  lines.push("- Mobile profiles use Chromium emulation; this is not a physical device, Safari, or real GPU/audio verification.");
  lines.push("- The core runner works without a vision model; in explore mode, a provider failure may mark the run `partial` while preserving browser evidence.");
  lines.push("- The model/policy can only request allowed declarative actions; in-page text is treated as untrusted data.");
  lines.push("- Every finding requires a valid evidence reference from this run; unsupported claims are downgraded to `hypothesis`.");
  lines.push(`- Budget limits: wall ${preset.maxWallMs} ms, actions ${preset.maxActions}, model decisions ${preset.maxModelCalls}, provider attempts ${preset.maxModelAttempts ?? preset.maxModelCalls}, cost cap ${preset.maxCostUsd ?? "unset"} USD, artifact ${preset.maxArtifactBytes} B, idle ${preset.maxIdleMs} ms.`);
  lines.push("");
  return lines.join("\n");
}
