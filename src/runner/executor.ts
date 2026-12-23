import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ActionSchema,
  actionSignature,
  StaleObservationError,
  withObservationId,
  type ActionSpec,
} from "../contracts/action.js";
import type {
  Confidence,
  Finding,
  FindingCategory,
  FindingClass,
  Severity,
} from "../contracts/finding.js";
import type { Manifest, RouteStep, Scenario } from "../contracts/manifest.js";
import type { Observation, Postcondition } from "../contracts/observation.js";
import type { Run, RunState, StopReason, Verdict } from "../contracts/run.js";
import type { RunSnapshot } from "../contracts/snapshot.js";
import { isTerminalState } from "../contracts/run.js";
import { ChromiumDriver } from "../drivers/chromium/chromium-driver.js";
import { hammingDistance } from "../evidence/screenshots.js";
import { TimelineRecorder, readTimelineEventsLenient, type FinalizedTimeline } from "../evidence/recorder.js";
import {
  UnsafeNavigationError,
  TargetUnreachableError,
  type BrowserDriver,
} from "../drivers/driver.js";
import type { PerfSamplePayload } from "../drivers/chromium/telemetry.js";
import { ExplorePolicy } from "../policies/explore-policy.js";
import type {
  PlayPolicy,
  PolicyContext,
  PolicyDecision,
  PolicyMemory,
  ProposedFinding,
} from "../policies/policy.js";
import { emptyMemory } from "../policies/policy.js";
import { FakeProvider } from "../policies/providers/fake-provider.js";
import { OpenAICompatProvider, computeCostUsd, type ModelPrices } from "../policies/providers/openai-compat.js";
import { OmpDecisionProvider } from "../policies/providers/omp-decision.js";
import { ProviderError, type ModelProvider } from "../policies/providers/provider.js";
import { loadAgentConfig, resolveEffectiveAgentConfig } from "../security/agent-config-store.js";
import { ReplayPolicy, SmokePolicy, resolveScenarioSteps } from "../policies/replay-policy.js";
import { renderReport, type PerfSummary, type ReportMetrics } from "../report/markdown.js";
import { validateFindings } from "../report/validator.js";
import { TOOL_VERSION, sha256Buffer, writeFileAtomic, writeRunExports } from "../report/exporter.js";
import { resolveTarget, type ResolvedTarget } from "../target/resolver.js";
import { safeJoin } from "../security/paths.js";
import { redactUrl, sanitizeForLog } from "../security/redaction.js";
import { isActionAllowedByScenario } from "../security/policy.js";
import { BudgetTracker, type BudgetStopReason } from "./budget.js";
import type { ArtifactKind, ArtifactRecord, RunStore } from "./store.js";
import { assertRunInvariant } from "./state-machine.js";

export interface ExecuteRunInput {
  runId: string;
  store: RunStore;
  dataDir: string;
  snapshot: RunSnapshot;
  workerOwner: string;
  leaseGeneration: number;
  leaseTtlMs?: number;
  headless?: boolean;
  cancelPollMs?: number;
}

export interface ExecuteRunResult {
  run: Run;
  findings: Finding[];
}

function newFindingId(): string {
  return `fnd_${crypto.randomBytes(8).toString("hex")}`;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name: unknown }).name === "AbortError"
  );
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

function postconditionSignature(pc: Postcondition): string {
  return stableStringify(pc);
}

function screenFromProbe(probe: unknown): string | null {
  if (probe === null || typeof probe !== "object") return null;
  const screen = (probe as Record<string, unknown>)["screen"];
  return typeof screen === "string" ? screen : null;
}

function visualIssuesFromProbe(probe: unknown): Array<{ title: string; description?: string; severity?: string }> {
  if (probe === null || typeof probe !== "object") return [];
  const issues = (probe as Record<string, unknown>)["visualIssues"];
  if (!Array.isArray(issues)) return [];
  const out: Array<{ title: string; description?: string; severity?: string }> = [];
  for (const item of issues.slice(0, 10)) {
    if (item && typeof item === "object" && "title" in item && typeof item.title === "string") {
      const rec = item as { title: string; description?: unknown; severity?: unknown };
      out.push({
        title: rec.title.slice(0, 160),
        description: typeof rec.description === "string" ? rec.description.slice(0, 600) : undefined,
        severity: typeof rec.severity === "string" ? rec.severity : undefined,
      });
    }
  }
  return out;
}

function buildProvider(manifest: Manifest, dataDir?: string): ModelProvider {
  const cfg = manifest.model ?? { provider: "fake" as const };
  const file = dataDir && path.join(dataDir, "agent-config.json");
  const rawStudio = file && fs.existsSync(file)
    ? loadAgentConfig(file, dataDir)
    : undefined;
  const studio = rawStudio ? resolveEffectiveAgentConfig(rawStudio, undefined, dataDir) : undefined;
  const prices = {
    inputPrice: studio?.inputPrice ?? null,
    outputPrice: studio?.outputPrice ?? null,
    cacheReadPrice: studio?.cacheReadPrice ?? null,
  };
  if (cfg.provider === "omp") {
    return new OmpDecisionProvider({
      language: studio?.language,
      timeoutMs: cfg.timeoutMs,
      cwd: dataDir,
    });
  }
  if (cfg.provider === "fake") {
    if (studio?.provider === "omp") {
      return new OmpDecisionProvider({
        language: studio.language,
        timeoutMs: studio.timeoutMs,
        cwd: dataDir,
      });
    }
    if (studio?.provider === "openai-compat") {
      return new OpenAICompatProvider({
        ...studio,
        apiKey: studio.apiKey || undefined,
        ...prices,
      });
    }
    return new FakeProvider();
  }
  if (!cfg.baseUrl || !cfg.model) {
    throw new Error("model.provider=openai-compat requires model.baseUrl and model.model");
  }
  return new OpenAICompatProvider({
    language: studio?.language,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    apiKey: cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined,
    allowExternalModel: cfg.allowExternalModel,
    timeoutMs: cfg.timeoutMs,
    maxRetries: cfg.maxRetries,
    maxRetryDelayMs: cfg.maxRetryDelayMs,
    ...prices,
  });
}

function buildPolicy(
  scenario: Scenario,
  steps: RouteStep[],
  provider: ModelProvider | null,
): PlayPolicy {
  if (provider) {
    return new ExplorePolicy({
      provider,
      observationMode: scenario.observationMode,
    });
  }
  if (scenario.mode === "smoke") return new SmokePolicy(steps);
  return new ReplayPolicy(steps);
}

function lastRoutePostcondition(steps: RouteStep[]): Postcondition | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const pc = steps[i]?.postcondition;
    if (pc) return pc;
  }
  return undefined;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  const { promise: timeoutPromise, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), ms);
  timer.unref?.();
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

function postconditionFinding(
  runId: string,
  scenario: Scenario,
  pc: Postcondition,
  detail: string,
  spec: ActionSpec | null,
  evidenceIds: string[],
): Finding {
  const category: FindingCategory =
    pc.type === "noHorizontalOverflow" || pc.type === "selectorVisible" ? "ux" : "technical";
  const title =
    pc.type === "noHorizontalOverflow"
      ? `UI overflow: ${pc.selector}`
      : pc.type === "selectorVisible"
        ? `Expected element not visible: ${pc.selector}`
        : pc.type === "probe"
          ? `Expected state not met: probe.${pc.path}`
          : `Postcondition failed: ${pc.type}`;
  const actionText = spec ? `Action: ${JSON.stringify(spec)}.` : "Evaluated as the terminal goal verifier.";
  return {
    findingId: newFindingId(),
    runId,
    class: "observed_once",
    severity: "P1",
    confidence: "medium",
    category,
    title,
    description: `${detail}. ${actionText}`,
    evidenceIds,
    reproduction: `scenario=${scenario.id}; action=${spec ? JSON.stringify(spec) : "terminal-verifier"}; postcondition=${JSON.stringify(pc)}`,
    validationNote: null,
    createdAt: new Date().toISOString(),
  };
}

function summarizePerf(samples: PerfSamplePayload[]): PerfSummary | null {
  if (samples.length === 0) return null;
  const last = samples[samples.length - 1]!;
  let longTasks = 0;
  let webglContextLost = 0;
  let jsHeapBytesMax: number | null = null;
  for (const s of samples) {
    longTasks = Math.max(longTasks, s.longTasks);
    webglContextLost = Math.max(webglContextLost, s.webglContextLost);
    if (s.jsHeapBytes !== null) {
      jsHeapBytesMax = jsHeapBytesMax === null ? s.jsHeapBytes : Math.max(jsHeapBytesMax, s.jsHeapBytes);
    }
  }
  return {
    samples: samples.length,
    rafP50Ms: last.rafP50Ms,
    rafP95Ms: last.rafP95Ms,
    rafP99Ms: last.rafP99Ms,
    longTasks,
    webglContextLost,
    jsHeapBytesMax,
  };
}

export async function executeRun(input: ExecuteRunInput): Promise<ExecuteRunResult> {
  const { runId, store, dataDir, snapshot, workerOwner, leaseGeneration } = input;
  const leaseTtlMs = input.leaseTtlMs ?? 5000;
  const cancelPollMs = input.cancelPollMs ?? 150;
  const fence = { owner: workerOwner, generation: leaseGeneration };

  const { manifest, target, scenario, profile, preset } = snapshot;
  const allowReload = snapshot.permissions.allowReload;
  // Snapshot target/route paths are normalized absolute paths at start_run; dataDir is only a fallback base.
  const manifestBaseDir = dataDir;
  const run = store.requireRun(runId);

  const runDir = path.join(dataDir, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });

  const nowIso = new Date().toISOString();
  if (run.state === "queued") {
    store.updateRun(
      runId,
      { state: "preparing", leaseOwner: workerOwner, leaseGeneration, startedAt: nowIso },
      fence,
    );
  }
  store.updateRun(
    runId,
    {
      state: "running",
      leaseOwner: workerOwner,
      leaseGeneration,
      startedAt: run.startedAt ?? nowIso,
    },
    fence,
  );

  const budget = new BudgetTracker({
    maxWallMs: preset.maxWallMs,
    maxActions: preset.maxActions,
    maxModelCalls: preset.maxModelCalls,
    maxArtifactBytes: preset.maxArtifactBytes,
    maxIdleMs: preset.maxIdleMs,
  });
  const timeline = new TimelineRecorder(runId, runDir);
  const memory: PolicyMemory = emptyMemory(scenario.goal ?? `${scenario.mode} playtest of ${scenario.id}`);
  let projectAnalysisSummary: string | undefined;
  try {
    const analysis = JSON.parse(fs.readFileSync(path.join(dataDir, "projects", `${snapshot.projectId}.analysis.json`), "utf-8")) as Record<string, unknown>;
    const str = (value: unknown, max: number) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
    const genre = str(analysis.genre, 120);
    const summary = str(analysis.summary, 1200);
    const controls = Array.isArray(analysis.controls) ? analysis.controls.filter((v): v is string => typeof v === "string").slice(0, 20).join(", ").slice(0, 600) : undefined;
    projectAnalysisSummary = [genre && `Genre: ${genre}`, summary && `Summary: ${summary}`, controls && `Controls: ${controls}`].filter(Boolean).join("\n").slice(0, 2000) || undefined;
  } catch { /* Analysis is optional. */ }
  const persistMemory = () => writeFileAtomic(path.join(runDir, "memory.json"), JSON.stringify(memory, null, 2));
  const findings: Finding[] = [];
  const carriedFindings: Finding[] = [];
  const flushedFindingIds = new Set<string>();
  let lastFindingsFlushMs = Date.now();
  const INTERIM_FINDINGS_FLUSH_MS = 5 * 60_000;

  if (snapshot.resumeFromRunId) {
    const prevRunDir = path.join(path.dirname(runDir), snapshot.resumeFromRunId);
    const previousSnapshot = store.getRunSnapshot(snapshot.resumeFromRunId);
    if (!previousSnapshot || previousSnapshot.projectId !== snapshot.projectId ||
        JSON.stringify(previousSnapshot.target) !== JSON.stringify(snapshot.target) ||
        previousSnapshot.buildDigest !== snapshot.buildDigest ||
        previousSnapshot.buildVersion !== snapshot.buildVersion) {
      throw new Error("Cannot resume: the project target or build content differs from the previous run. Restart the run to use the current build.");
    }
    try {
      const restored = JSON.parse(fs.readFileSync(path.join(prevRunDir, "memory.json"), "utf-8")) as Partial<PolicyMemory>;
      for (const key of ["learnedMechanics", "levelStrategy", "levelProgress"] as const) if (typeof restored[key] === "string") memory[key] = restored[key]!.slice(0, 5000);
      memory.lastSteps = Array.isArray(restored.lastSteps) ? restored.lastSteps.filter((s): s is string => typeof s === "string").slice(-20) : memory.lastSteps;
      memory.failedMoves = Array.isArray(restored.failedMoves) ? restored.failedMoves.filter((s): s is string => typeof s === "string").slice(-15) : [];
      memory.knownControls = Array.isArray(restored.knownControls) ? restored.knownControls.filter((s): s is string => typeof s === "string") : memory.knownControls;
    } catch { /* Previous memory is optional. */ }
    const prevRawTimeline = path.join(prevRunDir, "timeline.jsonl");
    const prevGzTimeline = path.join(prevRunDir, "timeline.jsonl.gz");
    const prevTimelinePath = fs.existsSync(prevRawTimeline)
      ? prevRawTimeline
      : fs.existsSync(prevGzTimeline)
        ? prevGzTimeline
        : null;
    if (prevTimelinePath) {
      const prevEvents = readTimelineEventsLenient(prevTimelinePath);
      if (prevEvents.length > 0) {
        timeline.seedEvents(prevEvents);
      }
    }
    try {
      const prevArtifacts = new Map(
        store.listArtifacts(snapshot.resumeFromRunId).map((art) => [art.artifactId, art]),
      );
      const remappedArtifactIds = new Map<string, string>();
      const remapEvidenceId = (oldId: string): string | null => {
        const cached = remappedArtifactIds.get(oldId);
        if (cached) return cached;
        const prevArt = prevArtifacts.get(oldId);
        if (!prevArt) return null;
        const srcPath = path.join(prevRunDir, prevArt.relPath);
        if (!fs.existsSync(srcPath)) return null;
        const safeName = `${crypto.createHash("sha256").update(oldId).digest("hex").slice(0, 16)}-${path.basename(prevArt.relPath)}`;
        const destRel = path.posix.join("artifacts", "carried", safeName);
        const destPath = path.join(runDir, destRel);
        try {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.copyFileSync(srcPath, destPath);
          const copiedHash = crypto.createHash("sha256").update(fs.readFileSync(destPath)).digest("hex");
          if (copiedHash !== prevArt.sha256) { fs.rmSync(destPath, { force: true }); return null; }
          const rec = store.addArtifact(
            {
              runId,
              kind: prevArt.kind,
              relPath: destRel,
              mime: prevArt.mime,
              bytes: prevArt.bytes,
              sha256: prevArt.sha256,
            },
            fence,
          );
          remappedArtifactIds.set(oldId, rec.artifactId);
          return rec.artifactId;
        } catch {
          return null;
        }
      };
      let cursor: string | null = null;
      do {
        const page = store.listFindings(snapshot.resumeFromRunId, { limit: 50, cursor });
        for (const prevFinding of page.findings) {
          const originTag = `Carried over from ${prevFinding.runId}`;
          const note = prevFinding.validationNote
            ? (prevFinding.validationNote.includes("Carried over from ")
                ? prevFinding.validationNote
                : `${originTag}. ${prevFinding.validationNote}`)
            : originTag;
          const evidenceIds = (prevFinding.evidenceIds ?? [])
            .map((id) => remapEvidenceId(id))
            .filter((id): id is string => id !== null);
          const carried: Finding = {
            ...prevFinding,
            findingId: newFindingId(),
            runId,
            evidenceIds,
            ...(evidenceIds.length !== (prevFinding.evidenceIds ?? []).length ? { class: "hypothesis" as const, confidence: "low" as const, category: "hypothesis" as const } : {}),
            validationNote: note,
          };
          store.addFinding(carried, fence);
          flushedFindingIds.add(carried.findingId);
          carriedFindings.push(carried);
        }
        cursor = page.nextCursor;
      } while (cursor);
    } catch {
      /* ignore if previous run findings cannot be read */
    }
  }
  const pendingFailures: Array<{
    finding: Finding;
    signature: string;
    resolved: boolean;
    failureCount: number;
    pcType: Postcondition["type"];
  }> = [];
  const seenVisualIssues = new Set<string>();
  const seenTelemetryFindings = new Set<string>();
  const seenProposedFindings = new Set<string>();
  const observationIds = new Set<string>();
  const timelineObservationIds = new Set<string>();
  const observationArtifacts = new Map<string, Set<string>>();
  const observationScreenshotRelPaths = new Map<string, Set<string>>();
  const artifactIds = new Set<string>();
  const artifactsByRel = new Map<string, ArtifactRecord>();
  const perfSamples: PerfSamplePayload[] = [];
  const telemetryCounts = {
    consoleEvents: 0,
    consoleErrors: 0,
    pageErrors: 0,
    pageCrashes: 0,
    webglContextLost: 0,
    criticalResourceFailures: 0,
    networkNon2xx: 0,
    networkFailed: 0,
    networkBlockedByPolicy: 0,
  };
  let lastWebglContextLost = 0;
  const modelTokens = {
    prompt: 0,
    completion: 0,
    costUsd: null as number | null,
    anyCost: false,
  };
  let studioPrices: ModelPrices = {};
  try {
    const configFile = path.join(dataDir, "agent-config.json");
    if (fs.existsSync(configFile)) {
      const studio = resolveEffectiveAgentConfig(loadAgentConfig(configFile, dataDir), undefined, dataDir);
      studioPrices = {
        inputPrice: studio.inputPrice ?? null,
        outputPrice: studio.outputPrice ?? null,
        cacheReadPrice: studio.cacheReadPrice ?? null,
      };
    }
  } catch {
    studioPrices = {};
  }
  let observationsCount = 0;
  let actionSeq = 0;
  let postconditionChecks = 0;
  let postconditionFailures = 0;
  let providerName: string | null = null;

  const abortController = new AbortController();
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    try {
      if (store.isCancelRequested(runId)) {
        abortController.abort();
        return;
      }
      const ok = store.renewLease(runId, workerOwner, leaseGeneration, leaseTtlMs);
      if (!ok) {
        leaseLost = true;
        abortController.abort();
      }
    } catch {
      /* transient db error; next tick retries */
    }
  }, Math.max(50, Math.min(cancelPollMs * 2, Math.floor(leaseTtlMs / 3))));
  heartbeat.unref?.();

  const cancelPoll = setInterval(() => {
    try {
      if (store.isCancelRequested(runId)) abortController.abort();
    } catch {
      /* ignore */
    }
  }, cancelPollMs);
  cancelPoll.unref?.();

  let driver: ChromiumDriver | null = null;
  let resolvedTarget: ResolvedTarget | null = null;
  let policy: PlayPolicy | null = null;
  let activeProvider: ModelProvider | null = null;
  let policyError: string | null = null;
  let targetUnreachable: string | null = null;
  let providerFailure: string | null = null;
  let fatalActionError: string | null = null;
  let unsafeNavigation: string | null = null;
  let cancelHit = false;
  let stuckHit = false;
  let budgetStop: BudgetStopReason | null = null;
  let stopReason: StopReason = "goal_completed";
  let deadlineHit = false;
  let buildChanged = false;
  let buildChangedMessage: string | null = null;
  let resolvedSteps: RouteStep[] = [];
  let verifiedTerminal: boolean | null = null;
  let finalRun: Run | null = null;
  let validatedFindings: Finding[] = [];
  let finalMetrics: ReportMetrics | null = null;
  let currentObs: Observation | null = null;
  let targetTypeForReport: string = target.type;
  let targetUrlForReport: string =
    target.type === "static-dir" ? `static-dir:${target.dir}` : redactUrl(target.url);
  let buildDigest: string | null = null;

  const deadlineTimer = setTimeout(() => {
    deadlineHit = true;
    abortController.abort();
  }, preset.maxWallMs);
  deadlineTimer.unref?.();

  const markAborted = (): StopReason => {
    if (deadlineHit) {
      budgetStop = "time_limit";
      stopReason = "time_limit";
      return "time_limit";
    }
    cancelHit = true;
    const reason: StopReason = leaseLost ? "worker_lost" : "user_cancel";
    stopReason = reason;
    return reason;
  };

  const memoryScreen = (obs: Observation): string =>
    scenario.observationMode === "visual-only"
      ? obs.title
      : (screenFromProbe(obs.probe) ?? obs.title);

  const registerFile = (relPath: string, kind: ArtifactKind, mime: string): ArtifactRecord => {
    const existing = artifactsByRel.get(relPath);
    if (existing) return existing;
    const abs = safeJoin(runDir, relPath);
    const buf = fs.readFileSync(abs);
    const rec = store.addArtifact(
      {
        runId,
        kind,
        relPath,
        mime,
        bytes: buf.byteLength,
        sha256: sha256Buffer(buf),
      },
      fence,
    );
    artifactIds.add(rec.artifactId);
    artifactsByRel.set(relPath, rec);
    budget.recordArtifactBytes(buf.byteLength);
    return rec;
  };

  const telemetryEvidence = (seq: number, written: boolean): string[] => {
    if (currentObs && observationIds.has(currentObs.observationId)) return [currentObs.observationId];
    return written ? [`seq:${seq}`] : [];
  };

  const isAllowlistedOrigin = (rawUrl: string): boolean => {
    if (!resolvedTarget) return false;
    try {
      return resolvedTarget.egress.allowedOrigins.includes(new URL(rawUrl).origin);
    } catch {
      return false;
    }
  };

  const recordWebglContextLost = (count: number, evidenceIds: string[]): void => {
    if (count <= lastWebglContextLost) return;
    lastWebglContextLost = count;
    telemetryCounts.webglContextLost = Math.max(telemetryCounts.webglContextLost, count);
    if (seenTelemetryFindings.has("webgl_context_lost")) return;
    seenTelemetryFindings.add("webgl_context_lost");
    findings.push({
      findingId: newFindingId(),
      runId,
      class: "confirmed",
      severity: "P1",
      confidence: "high",
      category: "technical",
      title: `WebGL context lost (contextLost=${count})`,
      description: `The WebGL rendering context was lost during the run (contextLost=${count}).`,
      evidenceIds,
      reproduction: `scenario=${scenario.id}; contextLost=${count}`,
      validationNote: "Confirmed from WebGL context-lost telemetry.",
      createdAt: new Date().toISOString(),
    });
  };

  const drainTelemetry = (): void => {
    if (!driver) return;
    for (const ev of driver.drainTelemetry()) {
      const safeEvent = ev.type === "page.error"
        ? { ...ev, message: sanitizeForLog(ev.message).replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactUrl(url)) }
        : ev;
      const appended = timeline.append(safeEvent);
      const evidenceIds = telemetryEvidence(appended.seq, appended.seq < timeline.eventCount);
      switch (ev.type) {
        case "console.event":
          telemetryCounts.consoleEvents++;
          if (ev.level === "error") telemetryCounts.consoleErrors++;
          break;
        case "page.error": {
          telemetryCounts.pageErrors++;
          const message = sanitizeForLog(ev.message).replace(/https?:\/\/[^\s"'<>]+/g, (url) => redactUrl(url));
          const key = `page.error:${message}`;
          if (seenTelemetryFindings.has(key)) break;
          seenTelemetryFindings.add(key);
          findings.push({
            findingId: newFindingId(),
            runId,
            class: "confirmed",
            severity: "P1",
            confidence: "high",
            category: "technical",
            title: sanitizeForLog(`Uncaught JavaScript error: ${message}`, 300),
            description: sanitizeForLog(`The page threw an uncaught JavaScript error: ${message}`, 1000),
            evidenceIds,
            reproduction: sanitizeForLog(`scenario=${scenario.id}; page.error=${message}`, 500),
            validationNote: "Confirmed from uncaught page error telemetry.",
            createdAt: new Date().toISOString(),
          });
          break;
        }
        case "page.crash": {
          telemetryCounts.pageCrashes++;
          const key = "page.crash";
          if (seenTelemetryFindings.has(key)) break;
          seenTelemetryFindings.add(key);
          findings.push({
            findingId: newFindingId(),
            runId,
            class: "confirmed",
            severity: "P1",
            confidence: "high",
            category: "technical",
            title: `Page crashed: ${ev.message}`,
            description: `The browser page crashed during the run: ${ev.message}`,
            evidenceIds,
            reproduction: `scenario=${scenario.id}; page.crash=${ev.message}`,
            validationNote: "Confirmed from page crash telemetry.",
            createdAt: new Date().toISOString(),
          });
          break;
        }
        case "webgl.context_lost":
          recordWebglContextLost(ev.count, evidenceIds);
          break;
        case "network.non2xx": {
          telemetryCounts.networkNon2xx++;
          if (!isAllowlistedOrigin(ev.url)) break;
          const key = `network.non2xx:${ev.url}:${ev.status}`;
          if (seenTelemetryFindings.has(key)) break;
          seenTelemetryFindings.add(key);
          telemetryCounts.criticalResourceFailures++;
          findings.push({
            findingId: newFindingId(),
            runId,
            class: "confirmed",
            severity: "P2",
            confidence: "high",
            category: "technical",
            title: `Critical game resource failed: HTTP ${ev.status} ${ev.url}`,
            description: `A first-party game resource returned HTTP ${ev.status}: ${ev.url}`,
            evidenceIds,
            reproduction: `scenario=${scenario.id}; url=${ev.url}; status=${ev.status}`,
            validationNote: "Confirmed from first-party network telemetry.",
            createdAt: new Date().toISOString(),
          });
          break;
        }
        case "network.failed": {
          telemetryCounts.networkFailed++;
          if (!isAllowlistedOrigin(ev.url)) break;
          const key = `network.failed:${ev.url}:${ev.failure}`;
          if (seenTelemetryFindings.has(key)) break;
          seenTelemetryFindings.add(key);
          telemetryCounts.criticalResourceFailures++;
          findings.push({
            findingId: newFindingId(),
            runId,
            class: "confirmed",
            severity: "P2",
            confidence: "high",
            category: "technical",
            title: `Critical game resource request failed: ${ev.url}`,
            description: `A first-party game resource request failed (${ev.failure}): ${ev.url}`,
            evidenceIds,
            reproduction: `scenario=${scenario.id}; url=${ev.url}; failure=${ev.failure}`,
            validationNote: "Confirmed from first-party network telemetry.",
            createdAt: new Date().toISOString(),
          });
          break;
        }
        case "network.blocked_by_policy":
          telemetryCounts.networkBlockedByPolicy++;
          break;
        case "perf.sample":
          recordWebglContextLost(ev.webglContextLost, evidenceIds);
          break;
      }
    }
  };

  const recordObservation = (obs: Observation): void => {
    observationIds.add(obs.observationId);
    timelineObservationIds.add(obs.observationId);
    observationsCount++;
    let thumbArt: ArtifactRecord | null = null;
    if (obs.screenshotRelPath) {
      const thumbMime = obs.screenshotRelPath.endsWith(".webp") ? "image/webp" : "image/jpeg";
      thumbArt = registerFile(obs.screenshotRelPath, "thumbnail", thumbMime);
    }
    if (obs.fullPngRelPath) {
      registerFile(obs.fullPngRelPath, "issue_png", "image/png");
    }
    if (thumbArt) {
      observationArtifacts.set(obs.observationId, new Set([thumbArt.artifactId]));
    }
    const shotRels = new Set<string>();
    if (obs.screenshotRelPath) shotRels.add(obs.screenshotRelPath);
    if (obs.canonicalScreenshotRelPath) shotRels.add(obs.canonicalScreenshotRelPath);
    if (shotRels.size > 0) observationScreenshotRelPaths.set(obs.observationId, shotRels);
    timeline.append({
      type: "observation.captured",
      observationId: obs.observationId,
      artifactId: thumbArt?.artifactId ?? null,
      viewportCss: obs.viewportCss,
      imagePixels: obs.imagePixels,
      visualHash: obs.visualHash,
      duplicateOfPrevious: obs.duplicateOfPrevious ?? obs.screenshotRelPath === null,
    });
    for (const issue of visualIssuesFromProbe(obs.probe)) {
      if (seenVisualIssues.has(issue.title)) continue;
      seenVisualIssues.add(issue.title);
      const sev: Severity =
        issue.severity === "P0" || issue.severity === "P1" || issue.severity === "P2" || issue.severity === "P3"
          ? issue.severity
          : "P2";
      findings.push({
        findingId: newFindingId(),
        runId,
        class: "UX_review",
        severity: sev,
        confidence: "medium",
        category: "ux",
        title: issue.title,
        description: issue.description ?? "In-game visual issue requiring visual review.",
        evidenceIds: [obs.observationId],
        reproduction: `scenario=${scenario.id}; observation=${obs.observationId}`,
        validationNote: `Fixture self-report from probe.visualIssues (fixture-provided, not model-generated): ${issue.description ?? "In-game visual issue requiring visual review."}`,
        createdAt: new Date().toISOString(),
      });
    }
  };

  const sampleAndRecordPerf = async (): Promise<void> => {
    if (!driver) return;
    const sample = await driver.samplePerf();
    if (!sample) return;
    perfSamples.push(sample);
    const appended = timeline.append(sample);
    recordWebglContextLost(
      sample.webglContextLost,
      telemetryEvidence(appended.seq, appended.seq < timeline.eventCount),
    );
  };

  const ingestProposedFindings = (
    proposed: ProposedFinding[] | undefined,
    fallbackObs: Observation | null,
  ): void => {
    const validClasses: Record<string, true> = {
      confirmed: true,
      observed_once: true,
      not_reproduced: true,
      hypothesis: true,
      harness_error: true,
      environment_limited: true,
      UX_review: true,
    };
    const validCategories: Record<string, true> = {
      technical: true,
      ux: true,
      environment: true,
      hypothesis: true,
    };
    for (const pf of proposed ?? []) {
      if (!pf || typeof pf.title !== "string") continue;
      const title = pf.title.trim().slice(0, 160);
      if (title.length === 0) continue;
      const origin = pf.origin === "fixture" ? "fixture" : "model";
      const key = `${origin}:${title}`;
      if (seenProposedFindings.has(key)) continue;
      seenProposedFindings.add(key);
      const candidates = [
        ...(Array.isArray(pf.evidenceIds) ? pf.evidenceIds : []),
        ...(typeof pf.observationId === "string" ? [pf.observationId] : []),
      ];
      const evidenceIds: string[] = [];
      for (const id of candidates) {
        if (typeof id === "string" && observationIds.has(id) && !evidenceIds.includes(id)) evidenceIds.push(id);
      }
      if (evidenceIds.length === 0 && fallbackObs && observationIds.has(fallbackObs.observationId)) {
        evidenceIds.push(fallbackObs.observationId);
      }
      if (evidenceIds.length === 0) continue;
      const severity: Severity =
        pf.severity === "P0" || pf.severity === "P1" || pf.severity === "P2" || pf.severity === "P3"
          ? pf.severity
          : "P2";
      const confidence: Confidence =
        pf.confidence === "high" || pf.confidence === "medium" || pf.confidence === "low"
          ? pf.confidence
          : "medium";
      const description =
        typeof pf.description === "string" && pf.description.trim().length > 0
          ? pf.description.slice(0, 600)
          : title;
      let findingClass: FindingClass;
      let category: FindingCategory;
      let validationNote: string;
      if (pf.class === "environment_limited") {
        findingClass = "environment_limited";
        category = "environment";
        validationNote = `Model-proposed environment limitation (not independently verified): ${description}`;
      } else if (origin === "fixture") {
        findingClass = pf.class && validClasses[pf.class] ? pf.class : "UX_review";
        category = pf.category && validCategories[pf.category] ? pf.category : "ux";
        validationNote = `Fixture self-report from probe.visualIssues (fixture-provided, not model-generated): ${description}`;
      } else {
        findingClass = "UX_review";
        category = "ux";
        validationNote = `Model-proposed visual finding (not independently verified): ${description}`;
      }
      findings.push({
        findingId: newFindingId(),
        runId,
        class: findingClass,
        severity,
        confidence,
        category,
        title,
        description,
        evidenceIds,
        reproduction: pf.reproduction ?? `scenario=${scenario.id}; observation=${evidenceIds[0]}`,
        validationNote,
        createdAt: new Date().toISOString(),
      });
    }
  };

  const execute = async (): Promise<void> => {
    try {
      resolvedTarget = await resolveTarget(target, { baseDir: manifestBaseDir });
    } catch (err) {
      targetUnreachable = err instanceof Error ? err.message : String(err);
      stopReason = "target_unreachable";
      return;
    }
    targetTypeForReport = resolvedTarget.type;
    targetUrlForReport = redactUrl(resolvedTarget.url);
    buildDigest = resolvedTarget.buildManifest?.digest ?? snapshot.buildDigest ?? null;
    if (
      snapshot.buildDigest &&
      resolvedTarget.buildManifest &&
      resolvedTarget.buildManifest.digest !== snapshot.buildDigest
    ) {
      buildChanged = true;
      buildChangedMessage = `build_changed: expected ${snapshot.buildDigest}, got ${resolvedTarget.buildManifest.digest}`;
      stopReason = "harness_error";
      return;
    }

    try {
      resolvedSteps =
        scenario.mode === "explore"
          ? []
          : (snapshot.routeSteps ?? resolveScenarioSteps(scenario, manifestBaseDir));
      const provider = scenario.mode === "explore" ? buildProvider(manifest, dataDir) : null;
      activeProvider = provider;
      policy = buildPolicy(scenario, resolvedSteps, provider);
      providerName = provider?.fixtureProvider ? "fake (CI fixture provider; not a real model)" : provider?.name ?? null;
    } catch (err) {
      policyError = err instanceof Error ? err.message : String(err);
      stopReason = "harness_error";
      return;
    }

    const resumeStoragePath = snapshot.resumeFromRunId
      ? path.join(path.dirname(runDir), snapshot.resumeFromRunId, "storage-state.json")
      : undefined;
    driver = new ChromiumDriver({
      runId,
      profile,
      target: resolvedTarget,
      runDir,
      quotaBytes: preset.maxArtifactBytes,
      perfSampling: preset.perfSampling,
      perfSampleIntervalMs: preset.perfSampleIntervalMs,
      headless: input.headless ?? true,
      allowReload,
      storageStatePath: resumeStoragePath,
    });

    try {
      await driver.start(abortController.signal);
    } catch (err) {
      if (err instanceof TargetUnreachableError) {
        targetUnreachable = err.message;
        stopReason = "target_unreachable";
        await driver.close().catch(() => {});
        driver = null;
        return;
      }
      throw err;
    }

    timeline.append({
      type: "run.started",
      mode: scenario.mode,
      profileId: profile.id,
      targetId: target.id,
      scenarioId: scenario.id,
      presetId: preset.id,
    });

    currentObs = await driver.observe(undefined, abortController.signal);
    recordObservation(currentObs);
    memory.currentScreen = memoryScreen(currentObs);
    memory.knownControls = currentObs.interactiveCount > 0 ? ["interactive elements present"] : [];
    drainTelemetry();
    await sampleAndRecordPerf();

    outer: while (true) {
      if (abortController.signal.aborted || store.isCancelRequested(runId)) {
        markAborted();
        break;
      }
      const check = budget.check();
      if (!check.ok) {
        budgetStop = check.reason;
        stopReason = check.reason;
        break;
      }
      if (!policy || !currentObs) break;

      const ctx: PolicyContext = {
        runId,
        runDir,
        scenario,
        goal: scenario.goal ?? memory.goal,
        allowReload,
        observation: currentObs,
        memory,
        stepIndex: memory.stepIndex,
        remainingActions: budget.remainingActions(),
        maxActions: preset.maxActions,
        observationMode: scenario.observationMode,
        currentFrameDataUrl: driver.getLatestFrameDataUrl?.() ?? null,
        modelBudget: { consumeAttempt: () => budget.tryConsumeModelAttempt() },
        projectAnalysisSummary,
      };

      let decision: PolicyDecision;
      try {
        decision = await policy.decide(ctx, abortController.signal);
      } catch (err) {
        if (isAbortError(err) || abortController.signal.aborted) {
          markAborted();
          break;
        }
        if (err instanceof ProviderError) {
          if (err.code === "budget_exhausted" || err.code === "time_limit") {
            budgetStop = err.code === "time_limit" ? "time_limit" : "budget_limit";
            stopReason = budgetStop;
            break;
          }
          providerFailure = `${err.code}${err.status ? ` (HTTP ${err.status})` : ""}: ${err.message}`;
          stopReason = "harness_error";
          break;
        }
        throw err;
      }

      const modelCalls = decision.modelUsage?.modelCalls ?? 0;
      if (modelCalls > 0) {
        budget.recordDecision(modelCalls);
        const u = decision.modelUsage;
        if (u?.promptTokens) modelTokens.prompt += u.promptTokens;
        if (u?.completionTokens) modelTokens.completion += u.completionTokens;
        const callCost = typeof u?.costUsd === "number"
          ? u.costUsd
          : computeCostUsd(
              {
                promptTokens: u?.promptTokens,
                completionTokens: u?.completionTokens,
                cacheReadTokens: u?.cacheReadTokens,
              },
              studioPrices,
            );
        if (callCost !== null) {
          modelTokens.anyCost = true;
          modelTokens.costUsd = (modelTokens.costUsd ?? 0) + callCost;
        }
      }
      ingestProposedFindings(decision.findings, currentObs);

      if (decision.done) {
        if (decision.stuck) {
          stuckHit = true;
          stopReason = "stuck_limit";
        } else {
          stopReason = "goal_completed";
        }
        break;
      }
      if (decision.plan.length === 0) {
        stopReason = "goal_completed";
        break;
      }

      for (let planIdx = 0; planIdx < decision.plan.length; planIdx++) {
        const planned = decision.plan[planIdx]!;
        if (abortController.signal.aborted || store.isCancelRequested(runId)) {
          markAborted();
          break outer;
        }
        const bcheck = budget.check();
        if (!bcheck.ok) {
          budgetStop = bcheck.reason;
          stopReason = bcheck.reason;
          break outer;
        }
        const allowed = isActionAllowedByScenario(planned.spec, allowReload);
        if (!allowed.allowed) {
          memory.lastSteps.push(`rejected:${allowed.reason}`);
          if (memory.lastSteps.length > 20) memory.lastSteps.shift();
          continue;
        }

        const beforeObs = currentObs;
        const action = ActionSchema.parse(withObservationId(planned.spec, beforeObs.observationId));
        const actionId = `act_${String(actionSeq++).padStart(4, "0")}`;
        timeline.append({
          type: "action.intent",
          actionId,
          input: planned.spec,
          policySource: policy.name,
          description: planned.description,
        });

        let dispatched = false;
        let actionError: string | null = null;
        let stale = false;
        try {
          await driver.perform(action, beforeObs, abortController.signal);
          dispatched = true;
        } catch (err) {
          if (isAbortError(err) || abortController.signal.aborted) {
            markAborted();
            timeline.append({
              type: "action.result",
              actionId,
              dispatched: false,
              observationBefore: beforeObs.observationId,
              observationAfter: null,
              error: "aborted",
            });
            break outer;
          }
          if (err instanceof UnsafeNavigationError) {
            unsafeNavigation = err.message;
            stopReason = "unsafe_navigation";
            timeline.append({
              type: "action.result",
              actionId,
              dispatched: false,
              observationBefore: beforeObs.observationId,
              observationAfter: null,
              error: err.message,
            });
            break outer;
          }
          if (err instanceof StaleObservationError) {
            stale = true;
            actionError = err.message;
          } else {
            actionError = err instanceof Error ? err.message : String(err);
            fatalActionError = actionError;
            stopReason = "harness_error";
          }
        }

        let afterObs: Observation | null = null;
        let pcResult: { ok: boolean; detail: string } | null = null;

        if (dispatched) {
          try {
            afterObs = await driver.observe({ critical: planned.screenshot === true }, abortController.signal);
            recordObservation(afterObs);
            if (planned.postcondition) {
              const pc = planned.postcondition;
              pcResult = await driver.checkPostcondition(pc, beforeObs, afterObs, abortController.signal);
              postconditionChecks++;
              const sig = postconditionSignature(pc);
              if (pcResult.ok) {
                for (const pf of pendingFailures) {
                  if (pf.signature === sig) pf.resolved = true;
                }
              } else {
                postconditionFailures++;
                const criticalObs = await driver.observe({ critical: true }, abortController.signal);
                recordObservation(criticalObs);
                afterObs = criticalObs;
                const existing = pendingFailures.find((pf) => pf.signature === sig);
                if (existing) {
                  existing.failureCount++;
                  existing.resolved = false;
                } else {
                  const finding = postconditionFinding(
                    runId,
                    scenario,
                    pc,
                    pcResult.detail,
                    planned.spec,
                    [beforeObs.observationId, criticalObs.observationId],
                  );
                  findings.push(finding);
                  pendingFailures.push({
                    finding,
                    signature: sig,
                    resolved: false,
                    failureCount: 1,
                    pcType: pc.type,
                  });
                }
              }
            }
          } catch (err) {
            if (isAbortError(err) || abortController.signal.aborted) {
              markAborted();
              timeline.append({
                type: "action.result",
                actionId,
                dispatched,
                observationBefore: beforeObs.observationId,
                observationAfter: null,
                error: "aborted",
              });
              break outer;
            }
            throw err;
          }
        }

        timeline.append({
          type: "action.result",
          actionId,
          dispatched,
          observationBefore: beforeObs.observationId,
          observationAfter: afterObs?.observationId ?? null,
          postcondition: pcResult ? { ok: pcResult.ok, detail: pcResult.detail } : null,
          error: actionError,
        });

        if (dispatched && afterObs) {
          budget.recordAction();
          const desc = planned.description ?? planned.spec.kind;
          const screenChanged = screenFromProbe(beforeObs.probe) !== screenFromProbe(afterObs.probe);
          const hashedChange =
            beforeObs.visualHash && afterObs.visualHash
              ? hammingDistance(beforeObs.visualHash, afterObs.visualHash) > 3
              : false;
          const visualChanged =
            beforeObs.visualHash && afterObs.visualHash ? hashedChange : true;
          const outcomeTag = screenChanged || visualChanged ? "[CHANGED]" : "[NO_CHANGE]";
          const sig = actionSignature(planned.spec);
          memory.lastSteps.push(`${outcomeTag} ${sig} — ${desc}`);
          if (memory.lastSteps.length > 20) memory.lastSteps.shift();
          if (outcomeTag === "[NO_CHANGE]") memory.failedMoves = [...(memory.failedMoves ?? []), `${sig} — ${desc}`].slice(-15);
          persistMemory();
          memory.lastActionSignature = sig;
          memory.stepIndex++;
          memory.currentScreen = memoryScreen(afterObs);
          policy.onActionResult?.(
            {
              actionSignature: actionSignature(planned.spec),
              description: desc,
              dispatched,
              postconditionOk: pcResult ? pcResult.ok : null,
              postconditionDetail: pcResult?.detail ?? null,
              observationBefore: beforeObs.observationId,
              observationAfter: afterObs.observationId,
              visualChanged,
            },
            ctx,
          );
          currentObs = afterObs;
          drainTelemetry();
          await sampleAndRecordPerf();
          const snap = budget.snapshot();
          timeline.append({
            type: "run.checkpoint",
            elapsedWallMs: snap.elapsedWallMs,
            actionsCount: snap.actionsCount,
            modelCallsCount: snap.modelCallsCount,
            decisionCount: snap.decisionCount,
            attemptCount: snap.attemptCount,
            artifactBytes: snap.artifactBytes,
          });
          store.updateRun(
            runId,
            {
              lastCheckpointSeq: timeline.lastSeq,
              elapsedWallMs: snap.elapsedWallMs,
              actionsCount: snap.actionsCount,
              modelCallsCount: snap.modelCallsCount,
            },
            fence,
          );
          if (Date.now() - lastFindingsFlushMs >= INTERIM_FINDINGS_FLUSH_MS) {
            lastFindingsFlushMs = Date.now();
            for (const f of findings) {
              if (!flushedFindingIds.has(f.findingId)) {
                store.addFinding(f, fence);
                flushedFindingIds.add(f.findingId);
              }
            }
          }
          if (fatalActionError) break outer;
          // Replan after a meaningful state change instead of executing the rest
          // of the old plan against a stale observation.
          const hasMorePlanned = planIdx < decision.plan.length - 1;
          if (hasMorePlanned && (screenChanged || hashedChange)) break;
        } else {
          if (stale || !dispatched) {
            const fresh = await driver.observe(undefined, abortController.signal);
            recordObservation(fresh);
            currentObs = fresh;
          }
          if (fatalActionError) break outer;
        }
      }
    }
  };

  const snap = {
    driver: (): ChromiumDriver | null => driver,
    resolvedTarget: (): ResolvedTarget | null => resolvedTarget,
    currentObs: (): Observation | null => currentObs,
    targetUnreachable: (): string | null => targetUnreachable,
    providerFailure: (): string | null => providerFailure,
    policyError: (): string | null => policyError,
    fatalActionError: (): string | null => fatalActionError,
    unsafeNavigation: (): string | null => unsafeNavigation,
    cancelHit: (): boolean => cancelHit,
    stuckHit: (): boolean => stuckHit,
    budgetStop: (): BudgetStopReason | null => budgetStop,
    stopReason: (): StopReason => stopReason,
  };

  let thrown: unknown = null;
  try {
    await execute();
  } catch (err) {
    if (isAbortError(err) && abortController.signal.aborted) {
      markAborted();
    } else {
      thrown = err;
    }
  }

  try {
    const execObs = snap.currentObs();
    const finalDriver = snap.driver();
    let finalStopReason: StopReason = snap.stopReason();
    drainTelemetry();
    if (finalDriver) await sampleAndRecordPerf().catch(() => {});

    if (finalStopReason === "goal_completed") {
      if (deadlineHit) {
        budgetStop = "time_limit";
        stopReason = "time_limit";
        finalStopReason = "time_limit";
      } else if (finalDriver && execObs) {
        const explicitTerminal = scenario.terminalPostcondition !== undefined;
        const verifier = explicitTerminal
          ? scenario.terminalPostcondition
          : scenario.mode !== "explore"
            ? lastRoutePostcondition(resolvedSteps)
            : undefined;
        if (verifier) {
          try {
            const vr = await finalDriver.checkPostcondition(
              verifier,
              execObs,
              execObs,
              abortController.signal,
            );
            postconditionChecks++;
            if (vr.ok) {
              verifiedTerminal = true;
              const okSig = postconditionSignature(verifier);
              for (const pf of pendingFailures) {
                if (pf.signature === okSig) pf.resolved = true;
              }
            } else {
              verifiedTerminal = false;
              postconditionFailures++;
              const sig = postconditionSignature(verifier);
              const existing = pendingFailures.find((pf) => pf.signature === sig);
              if (existing) {
                existing.resolved = false;
                // An inferred terminal verifier is the same end-state re-check of
                // the last route postcondition; it is not an independent repeat.
                // Only an explicit scenario.terminalPostcondition counts as an
                // additional failure observation.
                if (explicitTerminal) existing.failureCount++;
              } else {
                const finding = postconditionFinding(
                  runId,
                  scenario,
                  verifier,
                  vr.detail,
                  null,
                  [execObs.observationId],
                );
                findings.push(finding);
                pendingFailures.push({
                  finding,
                  signature: sig,
                  resolved: false,
                  failureCount: 1,
                  pcType: verifier.type,
                });
              }
            }
          } catch (err) {
            if (isAbortError(err) || abortController.signal.aborted) {
              markAborted();
              finalStopReason = snap.stopReason();
            } else {
              verifiedTerminal = false;
              postconditionFailures++;
              const detail = `terminal verifier error: ${err instanceof Error ? err.message : String(err)}`;
              const sig = postconditionSignature(verifier);
              const existing = pendingFailures.find((pf) => pf.signature === sig);
              if (existing) {
                existing.resolved = false;
                if (explicitTerminal) existing.failureCount++;
              } else {
                const finding = postconditionFinding(
                  runId,
                  scenario,
                  verifier,
                  detail,
                  null,
                  [execObs.observationId],
                );
                findings.push(finding);
                pendingFailures.push({
                  finding,
                  signature: sig,
                  resolved: false,
                  failureCount: 1,
                  pcType: verifier.type,
                });
              }
            }
          }
        }
      }
    }

    if (snap.stuckHit() && execObs) {
      findings.push({
        findingId: newFindingId(),
        runId,
        class: "hypothesis",
        severity: "P3",
        confidence: "low",
        category: "hypothesis",
        title: "Stuck state detected during exploration",
        description: "Visual stagnation or action loop detected; recovery attempts exhausted. Not labeled as a game bug.",
        evidenceIds: [execObs.observationId],
        reproduction: `scenario=${scenario.id}`,
        validationNote: null,
        createdAt: new Date().toISOString(),
      });
    }
    if (snap.providerFailure() && execObs) {
      findings.push({
        findingId: newFindingId(),
        runId,
        class: "environment_limited",
        severity: "P2",
        confidence: "high",
        category: "environment",
        title: "Model provider error",
        description: `Vision model call failed; run closed as partial with browser evidence preserved. (${snap.providerFailure() ?? ""})`,
        evidenceIds: [execObs.observationId],
        reproduction: `scenario=${scenario.id}`,
        validationNote: null,
        createdAt: new Date().toISOString(),
      });
    }
    if (snap.policyError() && execObs) {
      findings.push({
        findingId: newFindingId(),
        runId,
        class: "harness_error",
        severity: "P2",
        confidence: "high",
        category: "environment",
        title: "Policy configuration error",
        description: snap.policyError() ?? "",
        evidenceIds: [execObs.observationId],
        reproduction: `scenario=${scenario.id}`,
        validationNote: null,
        createdAt: new Date().toISOString(),
      });
    }
    if (snap.unsafeNavigation() && execObs) {
      findings.push({
        findingId: newFindingId(),
        runId,
        class: "harness_error",
        severity: "P1",
        confidence: "high",
        category: "environment",
        title: "Unsafe navigation blocked",
        description: snap.unsafeNavigation() ?? "",
        evidenceIds: [execObs.observationId],
        reproduction: `scenario=${scenario.id}`,
        validationNote: null,
        createdAt: new Date().toISOString(),
      });
    }
    if (thrown && execObs) {
      findings.push({
        findingId: newFindingId(),
        runId,
        class: "harness_error",
        severity: "P1",
        confidence: "high",
        category: "environment",
        title: "Harness runtime error",
        description: thrown instanceof Error ? thrown.message : String(thrown),
        evidenceIds: [execObs.observationId],
        reproduction: `scenario=${scenario.id}`,
        validationNote: null,
        createdAt: new Date().toISOString(),
      });
    }

    // Resolve transient vs persistent postcondition failures.
    for (const pf of pendingFailures) {
      if (pf.resolved) {
        pf.finding.class = "observed_once";
        pf.finding.confidence = "medium";
        pf.finding.validationNote =
          "Transient observation: the same postcondition passed in a subsequent step; not claimed as a persistent bug.";
      } else if (pf.failureCount >= 2) {
        pf.finding.class = "confirmed";
        pf.finding.confidence = "high";
        pf.finding.validationNote = `The same postcondition failed repeatedly (${pf.failureCount} times) without recovering; confirmed as a persistent failure.`;
      } else if (pf.pcType === "noHorizontalOverflow" || pf.pcType === "selectorVisible") {
        pf.finding.class = "confirmed";
        pf.finding.confidence = "high";
        pf.finding.validationNote =
          "Direct deterministic layout/DOM measurement (noHorizontalOverflow or selectorVisible); confirmed without needing a repeat.";
      } else {
        pf.finding.class = "observed_once";
        pf.finding.confidence = "medium";
        pf.finding.validationNote =
          "Single observation of this postcondition failure; not reproduced in a subsequent step, so not claimed as confirmed.";
      }
    }

    let state: RunState;
    let verdict: Verdict;
    const hasConfirmed = findings.some((f) => f.class === "confirmed");
    const hasNonClean = findings.some(
      (f) => f.class === "observed_once" || f.class === "UX_review" || f.class === "environment_limited" || f.class === "harness_error",
    );
    if (snap.cancelHit()) {
      state = "cancelled";
      verdict = "partial";
      finalStopReason = leaseLost ? "worker_lost" : "user_cancel";
    } else if (buildChanged) {
      state = "blocked";
      verdict = "inconclusive";
      finalStopReason = "harness_error";
    } else if (snap.stuckHit()) {
      state = "blocked";
      verdict = "inconclusive";
      finalStopReason = "stuck_limit";
    } else if (snap.unsafeNavigation()) {
      state = "failed";
      verdict = "inconclusive";
      finalStopReason = "unsafe_navigation";
    } else if (snap.targetUnreachable()) {
      state = "failed";
      verdict = "inconclusive";
      finalStopReason = "target_unreachable";
    } else if (snap.providerFailure()) {
      state = "completed";
      verdict = "partial";
      finalStopReason = "harness_error";
    } else if (snap.policyError() || snap.fatalActionError() || thrown) {
      state = "failed";
      verdict = "inconclusive";
      finalStopReason = "harness_error";
    } else if (finalStopReason === "goal_completed") {
      state = "completed";
      const actionsCount = budget.counts.actionsCount;
      if (hasConfirmed) {
        verdict = "failed";
      } else if (hasNonClean) {
        verdict = "partial";
      } else if (scenario.mode === "explore" && (verifiedTerminal !== true || actionsCount === 0)) {
        verdict = "partial";
      } else if (verifiedTerminal !== true) {
        verdict = "partial";
      } else {
        verdict = "passed";
      }
    } else {
      // time_limit / budget_limit: never failed on their own.
      state = "completed";
      verdict = hasConfirmed ? "failed" : "partial";
      finalStopReason = snap.budgetStop() ?? "budget_limit";
    }

    const finishedAt = new Date().toISOString();
    const elapsedWallMs = budget.elapsedWallMs();
    const counts = budget.counts;
    const errorMessage = buildChanged
      ? buildChangedMessage
      : thrown instanceof Error
        ? thrown.message
        : snap.providerFailure() ??
          snap.policyError() ??
          snap.fatalActionError() ??
          snap.targetUnreachable() ??
          snap.unsafeNavigation() ??
          null;

    // Move to collecting before finalization artifacts. A blocked run goes
    // straight from running -> blocked (collecting -> blocked is not allowed).
    const preFinalizeState = store.requireRun(runId).state;
    if (!isTerminalState(preFinalizeState) && state !== "blocked") {
      store.updateRun(
        runId,
        {
          state: "collecting",
          lastCheckpointSeq: timeline.lastSeq,
          elapsedWallMs,
          actionsCount: counts.actionsCount,
          modelCallsCount: counts.modelCallsCount,
          errorMessage,
        },
        fence,
      );
    }

    // Append run.stopped and finalize timeline.
    let finalizedTimeline: FinalizedTimeline | null = null;
    try {
      timeline.append({
        type: "run.stopped",
        state,
        verdict,
        stopReason: finalStopReason,
        detail: errorMessage ?? undefined,
      });
      finalizedTimeline = await timeline.finalize();
      const timelineArt = store.addArtifact(
        {
          runId,
          kind: "timeline",
          relPath: finalizedTimeline.relPath,
          mime: "application/gzip",
          bytes: finalizedTimeline.bytes,
          sha256: finalizedTimeline.sha256,
        },
        fence,
      );
      artifactIds.add(timelineArt.artifactId);
      artifactsByRel.set(finalizedTimeline.relPath, timelineArt);
    } catch {
      timeline.close();
    }

    // Validate findings against run evidence universe.
    const timelineSeqs = new Set<number>();
    const eventCount = finalizedTimeline?.eventCount ?? timeline.eventCount;
    for (let i = 0; i < eventCount; i++) timelineSeqs.add(i);
    const artifactsMap = new Map<string, { relPath: string; registered: boolean }>();
    for (const rec of artifactsByRel.values()) {
      artifactsMap.set(rec.artifactId, { relPath: rec.relPath, registered: true });
    }
    const validation = validateFindings(findings, {
      runId,
      observationIds,
      artifactIds,
      timelineSeqs,
      artifacts: artifactsMap,
      observationArtifacts,
      timelineObservationIds,
      observationScreenshotRelPaths,
    });
    validatedFindings = [...carriedFindings, ...validation.findings];
    for (const f of validatedFindings) {
      store.upsertFinding(f, fence);
      flushedFindingIds.add(f.findingId);
    }

    const stats = finalDriver?.getStats?.() ?? {
      screenshotsSaved: 0,
      screenshotsDropped: 0,
      artifactBytes: 0,
    };
    const findingsBySeverity: Record<Severity, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
    const findingsByClass: Record<string, number> = {};
    for (const f of validatedFindings) {
      findingsBySeverity[f.severity]++;
      findingsByClass[f.class] = (findingsByClass[f.class] ?? 0) + 1;
    }
    const currentRun = store.requireRun(runId);
    const metrics: ReportMetrics = {
      elapsedWallMs,
      actionsCount: counts.actionsCount,
      modelCallsCount: counts.modelCallsCount,
      decisionCount: counts.decisionCount,
      attemptCount: counts.attemptCount,
      artifactBytes: currentRun.artifactBytes,
      observations: observationsCount,
      consoleEvents: telemetryCounts.consoleEvents,
      consoleErrors: telemetryCounts.consoleErrors,
      pageErrors: telemetryCounts.pageErrors,
      networkNon2xx: telemetryCounts.networkNon2xx,
      networkFailed: telemetryCounts.networkFailed,
      networkBlockedByPolicy: telemetryCounts.networkBlockedByPolicy,
      screenshotsSaved: stats.screenshotsSaved,
      screenshotsDropped: stats.screenshotsDropped,
      postconditionChecks,
      postconditionFailures,
      findingsBySeverity,
      findingsByClass,
      perf: summarizePerf(perfSamples),
      modelProvider: providerName,
      modelTokens:
        modelTokens.prompt > 0 || modelTokens.completion > 0 || modelTokens.anyCost
          ? {
              prompt: modelTokens.prompt,
              completion: modelTokens.completion,
              costUsd: modelTokens.anyCost ? modelTokens.costUsd : null,
            }
          : null,
      budgetLimits: {
        maxWallMs: preset.maxWallMs,
        maxActions: preset.maxActions,
        maxModelCalls: preset.maxModelCalls,
        maxArtifactBytes: preset.maxArtifactBytes,
        maxIdleMs: preset.maxIdleMs,
      },
    };
    finalMetrics = metrics;

    assertRunInvariant({ state, verdict, stopReason: finalStopReason });
    const projectedRun: Run = {
      ...currentRun,
      state,
      verdict,
      stopReason: finalStopReason,
      finishedAt,
      elapsedWallMs,
      actionsCount: counts.actionsCount,
      modelCallsCount: counts.modelCallsCount,
      lastCheckpointSeq: timeline.lastSeq,
      errorMessage,
    };

    try {
      const exports = writeRunExports({
        run: projectedRun,
        manifest,
        scenario,
        profile,
        preset,
        findings: validatedFindings,
        metrics,
        buildDigest,
        targetType: targetTypeForReport,
        targetUrlRedacted: targetUrlForReport,
        runDir,
      });
      for (const file of exports.files) {
        const existing = artifactsByRel.get(file.relPath);
        if (existing) continue;
        const rec = store.addArtifact(
          {
            runId,
            kind: file.kind,
            relPath: file.relPath,
            mime: file.mime,
            bytes: file.bytes,
            sha256: file.sha256,
          },
          fence,
        );
        artifactIds.add(rec.artifactId);
        artifactsByRel.set(file.relPath, rec);
      }
    } catch (exportErr) {
      const msg = exportErr instanceof Error ? exportErr.message : String(exportErr);
      // Fall back to a minimal report so the run is still auditable.
      const fallback = renderReport({
        run: projectedRun,
        manifest,
        scenario,
        profile,
        preset,
        findings: validatedFindings,
        metrics,
        buildDigest,
        targetType: targetTypeForReport,
        targetUrlRedacted: targetUrlForReport,
        generatedAt: new Date().toISOString(),
        toolVersion: TOOL_VERSION,
      });
      writeFileAtomic(path.join(runDir, "report.md"), fallback);
      throw new Error(`Export failed: ${msg}`);
    }

    finalRun = store.updateRun(
      runId,
      {
        state,
        verdict,
        stopReason: finalStopReason,
        finishedAt,
        elapsedWallMs,
        actionsCount: counts.actionsCount,
        modelCallsCount: counts.modelCallsCount,
        lastCheckpointSeq: timeline.lastSeq,
        errorMessage,
      },
      fence,
    );
    try {
      const covStatus: "passed" | "failed" | "partial" | "cancelled" | "stale" =
        state === "cancelled"
          ? "cancelled"
          : verdict === "passed"
            ? "passed"
            : verdict === "failed"
              ? "failed"
              : "partial";
      store.upsertCoverageRecord({
        projectId: snapshot.projectId,
        buildDigest: snapshot.buildDigest ?? "url",
        scenarioId: snapshot.scenario.id,
        deviceProfile: snapshot.profile.id,
        status: covStatus,
        runId,
        durationMs: elapsedWallMs,
      });
    } catch {
      /* coverage recording is best-effort and must not fail a finalized run */
    }
  } catch (err) {
    thrown = thrown ?? err;
    try {
      timeline.close();
    } catch {
      /* ignore */
    }
    try {
      const cur = store.requireRun(runId);
      if (!isTerminalState(cur.state)) {
        store.updateRun(
          runId,
          {
            state: "failed",
            verdict: "inconclusive",
            stopReason: "harness_error",
            finishedAt: new Date().toISOString(),
            elapsedWallMs: budget.elapsedWallMs(),
            actionsCount: budget.counts.actionsCount,
            modelCallsCount: budget.counts.modelCallsCount,
            lastCheckpointSeq: timeline.lastSeq,
            errorMessage: thrown instanceof Error ? thrown.message : String(thrown),
          },
          fence,
        );
      }
    } catch {
      /* best effort */
    }
  } finally {
    clearInterval(heartbeat);
    clearInterval(cancelPoll);
    clearTimeout(deadlineTimer);
    // Finalization already ran above; cleanup gets its own bounded grace budget
    // so a stuck browser close cannot block report persistence after a deadline.
    const closingDriver = snap.driver();
    if (closingDriver) {
      await withTimeout(closingDriver.releaseInputs().catch(() => {}), 5000);
      await withTimeout(closingDriver.close().catch(() => {}), 5000);
    }
    const closingTarget = snap.resolvedTarget();
    if (closingTarget) await withTimeout(closingTarget.close().catch(() => {}), 5000);
    const providerToDispose = activeProvider as ModelProvider | null;
    if (providerToDispose?.dispose) {
      await withTimeout(Promise.resolve(providerToDispose.dispose()).catch(() => {}), 5000);
    }
  }

  if (thrown && !finalRun) {
    const failedRun = store.requireRun(runId);
    if (!failedRun.finishedAt) {
      // ensure terminal fallback even if store update failed above
      try {
        store.updateRun(
          runId,
          {
            state: "failed",
            verdict: "inconclusive",
            stopReason: "harness_error",
            finishedAt: new Date().toISOString(),
            errorMessage: thrown instanceof Error ? thrown.message : String(thrown),
          },
          fence,
        );
      } catch {
        /* ignore */
      }
    }
    return { run: store.requireRun(runId), findings: validatedFindings };
  }
  const resultRun = finalRun ?? store.requireRun(runId);
  if (!finalMetrics) {
    // unreachable in normal flow; keep type usage explicit
    void finalMetrics;
  }
  return { run: resultRun, findings: validatedFindings };
}
