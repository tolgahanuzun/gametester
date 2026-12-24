import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import YAML from "yaml";
import { isTerminalState } from "../src/contracts/run.js";

function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch {
    // Windows can briefly hold the OMP mock child cwd after teardown; never fail the benchmark on temp cleanup.
  }
}
import { PlaytestService } from "../src/runner/service.js";
import { startWorker } from "../src/runner/worker.js";

type ProviderKind = "local-mock" | "omp-mock" | "openai-compat" | "omp";

interface Args {
  providers: ProviderKind[];
  cold: number;
  warm: number;
  out: string | null;
  optInReal: boolean;
  baseUrl: string;
  model: string;
  ompModel: string;
  apiKeyEnv: string;
  allowExternal: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    providers: ["local-mock", "omp-mock"],
    cold: 3,
    warm: 3,
    out: null,
    optInReal: false,
    baseUrl: "",
    model: "",
    ompModel: "",
    apiKeyEnv: "",
    allowExternal: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? "";
    if (a === "--providers") {
      const list = next().split(",").map((v) => v.trim()).filter(Boolean) as ProviderKind[];
      const allowed: ProviderKind[] = ["local-mock", "omp-mock", "openai-compat", "omp"];
      if (list.length === 0 || list.some((p) => !allowed.includes(p))) {
        throw new Error(`Invalid --providers; allowed: ${allowed.join(",")}`);
      }
      args.providers = list;
    } else if (a === "--cold") args.cold = Math.max(1, Number(next()) || 1);
    else if (a === "--warm") args.warm = Math.max(1, Number(next()) || 1);
    else if (a === "--out") args.out = next();
    else if (a === "--opt-in-real") args.optInReal = true;
    else if (a === "--base-url") args.baseUrl = next();
    else if (a === "--model") args.model = next();
    else if (a === "--omp-model") args.ompModel = next();
    else if (a === "--api-key-env") args.apiKeyEnv = next();
    else if (a === "--allow-external") args.allowExternal = true;
    else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "Usage: tsx scripts/provider-benchmark.ts [--providers local-mock,omp-mock] [--cold 3] [--warm 3] [--out file.json]\n" +
          "Real providers are opt-in only: --providers openai-compat,omp --opt-in-real [--base-url URL --model ID --api-key-env ENV --allow-external] [--omp-model provider/model]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  const real = args.providers.some((p) => p === "openai-compat" || p === "omp");
  if (real && !args.optInReal) {
    throw new Error("Real provider benchmark is opt-in: pass --opt-in-real and explicit provider/model configuration.");
  }
  if (args.providers.includes("openai-compat")) {
    if (!args.baseUrl || !args.model) throw new Error("openai-compat benchmark requires --base-url and --model");
    if (args.apiKeyEnv && !process.env[args.apiKeyEnv]) {
      throw new Error(`Environment variable ${args.apiKeyEnv} is not set (credentials are never passed in argv)`);
    }
  }
  if (args.providers.includes("omp") && !args.ompModel) {
    throw new Error("OMP benchmark requires --omp-model provider/model (uses OMP's own configured auth)");
  }
  if (real) {
    args.cold = Math.min(args.cold, 3);
    args.warm = Math.min(args.warm, 3);
  }
  return args;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarizeNumbers(values: number[]): { count: number; min: number | null; median: number | null; p95: number | null; max: number | null } {
  if (values.length === 0) return { count: 0, min: null, median: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    min: sorted[0]!,
    median: percentile(values, 50),
    p95: percentile(values, 95),
    max: sorted[sorted.length - 1]!,
  };
}

function writeFixtureSite(siteDir: string): void {
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(
    path.join(siteDir, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#111;color:#fff">
      <button id="go" style="position:fixed;left:20px;top:20px;width:220px;height:90px;font-size:24px">Start</button>
      <div id="status" style="position:fixed;left:20px;top:140px;font-size:20px">Menu</div>
      <script>
        window.__GAME_QA_PROBE__ = { screen: "menu" };
        document.getElementById("go").addEventListener("click", function () {
          window.__GAME_QA_PROBE__ = { screen: "level2" };
          document.getElementById("status").textContent = "Level 2";
        });
      </script>
    </body></html>`,
    "utf-8",
  );
}

interface MockDecisionServer {
  close(): Promise<void>;
  baseUrl: string;
  stats: () => { requests: number; inputBytes: number; latencies: number[] };
}

async function startMockDecisionServer(): Promise<MockDecisionServer> {
  let requests = 0;
  let inputBytes = 0;
  const latencies: number[] = [];
  const lastRequestAt: number[] = [];
  const server = http.createServer((req, res) => {
    const now = Date.now();
    if (lastRequestAt.length > 0) latencies.push(now - lastRequestAt[lastRequestAt.length - 1]!);
    lastRequestAt.push(now);
    requests++;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf-8");
      inputBytes += Buffer.byteLength(bodyText, "utf-8");
      let decision: unknown;
      if (requests === 1) {
        decision = {
          plan: [{ action: { kind: "tap", at: { x: 20 / 1440 + (110 / 1440), y: 20 / 900 + (45 / 900) } }, description: "tap Start" }],
          done: false,
          confidence: 0.9,
        };
      } else {
        decision = { plan: [], done: true, confidence: 0.9 };
      }
      // Small deterministic mock latency (not a real model).
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify(decision) } }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        }));
      }, 15);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock server bind failed");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    stats: () => ({ requests, inputBytes, latencies: [...latencies] }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeMockOmpScript(dir: string): string {
  const script = path.join(dir, "mock-omp-rpc.mjs");
  fs.writeFileSync(
    script,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let prompts = 0;
let settled = false;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });
rl.on("line", (line) => {
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  if (cmd.type === "prompt") {
    prompts++;
    send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    const decision = prompts === 1
      ? { plan: [{ action: { kind: "tap", at: { x: 20 / 1440 + 110 / 1440, y: 20 / 900 + 45 / 900 } }, description: "tap Start" }], done: false, confidence: 0.9 }
      : { plan: [], done: true, confidence: 0.9 };
    setTimeout(() => {
      send({ id: cmd.id, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(decision) }] } });
      send({ type: "prompt_result", id: cmd.id, agentInvoked: true, status: "completed", sessionSettled: true });
      send({ type: "session_settled" });
    }, 15);
  } else if (cmd.type === "abort") {
    send({ id: cmd.id, type: "response", command: "abort", success: true });
  } else if (typeof cmd.type === "string") {
    send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
  }
  if (prompts >= 3 && !settled) settled = true;
});
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`,
    "utf-8",
  );
  return script;
}

function chromiumVersion(): string | null {
  try {
    const out = spawnSync(chromium.executablePath(), ["--version"], { encoding: "utf-8", timeout: 5000 });
    return out.stdout.trim() || out.stderr.trim() || null;
  } catch {
    return null;
  }
}

function ompVersion(): string | null {
  try {
    const out = spawnSync(process.platform === "win32" ? "omp.exe" : "omp", ["--version"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    return out.stdout.trim() || out.stderr.trim() || null;
  } catch {
    return null;
  }
}

function buildManifest(args: Args, provider: ProviderKind, siteDir: string): Record<string, unknown> {
  const model =
    provider === "local-mock"
      ? { provider: "openai-compat", baseUrl: "", model: "mock-vlm", allowExternalModel: false, timeoutMs: 10000, maxRetries: 0 }
      : provider === "omp-mock"
        ? { provider: "omp", timeoutMs: 10000, maxRetries: 0 }
        : provider === "openai-compat"
          ? {
              provider: "openai-compat",
              baseUrl: args.baseUrl,
              model: args.model,
              ...(args.apiKeyEnv ? { apiKeyEnv: args.apiKeyEnv } : {}),
              allowExternalModel: args.allowExternal || !/^http:\/\/(127\.0\.0\.1|localhost)/.test(args.baseUrl),
              timeoutMs: 90000,
              maxRetries: 2,
              maxRetryDelayMs: 5000,
            }
          : { provider: "omp", model: args.ompModel, timeoutMs: 90000, maxRetries: 0 };
  return {
    version: 1,
    projectId: "provider-bench",
    name: "Provider Benchmark",
    model,
    presets: [
      {
        id: "bench",
        maxWallMs: 120000,
        maxActions: 10,
        maxModelCalls: 6,
        maxModelAttempts: 8,
        maxArtifactBytes: 25_000_000,
        maxIdleMs: 15000,
      },
    ],
    targets: [{ id: "bench-game", type: "static-dir", dir: siteDir, entry: "index.html" }],
    scenarios: [
      {
        id: "bench-explore",
        targetId: "bench-game",
        mode: "explore",
        profile: "desktop",
        preset: "bench",
        goal: "Click Start and reach the Level 2 status text",
        observationMode: "visual-only",
        terminalPostcondition: { type: "textVisible", text: "Level 2" },
      },
    ],
  };
}

interface TrialResult {
  trial: number;
  state: string;
  verdict: string | null;
  stopReason: string | null;
  goalVerification: string | null;
  elapsedWallMs: number;
  actionsCount: number;
  modelCallsCount: number;
  decisions: number;
  attempts: number;
  actionsPerMinute: number | null;
  queueMs: number | null;
  browserReadyMs: number | null;
  firstActionMs: number | null;
  inputDispatch: ReturnType<typeof summarizeNumbers>;
  modelLatency: ReturnType<typeof summarizeNumbers>;
  frameCapture: ReturnType<typeof summarizeNumbers>;
  frameEncode: ReturnType<typeof summarizeNumbers>;
  modelInputBytes: number;
  frameBytesMax: number;
  tokens: { prompt: number; completion: number; costUsd: number | null; costKind: string | null; unknownCost: boolean } | null;
  artifacts: number;
  findings: number;
  observations: number;
  falsePass: boolean;
  verifiedGoal: boolean;
}

async function runTrial(
  dataDir: string,
  provider: ProviderKind,
  args: Args,
  trial: number,
  cold: boolean,
): Promise<{ result: TrialResult; mockStats: { requests: number; inputBytes: number } }> {
  const siteDir = path.join(dataDir, "site");
  writeFixtureSite(siteDir);
  const mockServer = provider === "local-mock" ? await startMockDecisionServer() : null;
  const mockOmpScript = provider === "omp-mock" ? writeMockOmpScript(dataDir) : null;
  const oldBin = process.env.GAMETESTER_OMP_BIN;
  const oldArgs = process.env.GAMETESTER_OMP_ARGS;
  if (mockOmpScript) {
    process.env.GAMETESTER_OMP_BIN = process.execPath;
    process.env.GAMETESTER_OMP_ARGS = JSON.stringify([mockOmpScript]);
  }
  const manifest = buildManifest(args, provider, siteDir);
  if (provider === "local-mock" && mockServer) {
    (manifest["model"] as Record<string, unknown>)["baseUrl"] = mockServer.baseUrl;
  }
  const manifestPath = path.join(dataDir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify(manifest), "utf-8");
  const service = new PlaytestService({ dataDir });
  const worker = startWorker({ dataDir, pollMs: 25, headless: true });
  try {
    service.registerProject(manifestPath);
    const t0 = Date.now();
    const started = service.startRun({ projectId: "provider-bench", scenarioId: "bench-explore" });
    let run = service.getRun(started.run.runId);
    const deadline = Date.now() + 150000;
    while (!isTerminalState(run.state)) {
      if (Date.now() > deadline) throw new Error(`Trial timed out (state=${run.state})`);
      await new Promise((r) => setTimeout(r, 40));
      run = service.getRun(started.run.runId);
    }
    const wallFromClient = Date.now() - t0;
    const runDir = service.runDir(run.runId);
    const timelinePath = path.join(runDir, "timeline.jsonl.gz");
    const events = service.getTimeline(run.runId);
    const runStarted = events.find((e) => e.type === "run.started");
    const firstObservation = events.find((e) => e.type === "observation.captured");
    const firstIntent = events.find((e) => e.type === "action.intent");
    const intents = new Map<string, number>();
    const dispatchMs: number[] = [];
    const modelLatencies: number[] = [];
    const captureMs: number[] = [];
    const encodeMs: number[] = [];
    let inputBytes = 0;
    let frameBytesMax = 0;
    for (const ev of events) {
      if (ev.type === "action.intent") intents.set(ev.actionId, ev.tMs);
      else if (ev.type === "action.result") {
        const startMs = intents.get(ev.actionId);
        if (startMs !== undefined) dispatchMs.push(Math.max(0, ev.tMs - startMs));
      } else if (ev.type === "model.decision") {
        modelLatencies.push(ev.durationMs);
        inputBytes += ev.inputBytes ?? 0;
      } else if (ev.type === "observation.captured") {
        if (typeof ev.captureMs === "number") captureMs.push(ev.captureMs);
        if (typeof ev.encodeMs === "number") encodeMs.push(ev.encodeMs);
        if (typeof ev.frameBytes === "number") frameBytesMax = Math.max(frameBytesMax, ev.frameBytes);
      }
    }
    const metricsPath = path.join(runDir, "metrics.json");
    const metrics = fs.existsSync(metricsPath)
      ? (JSON.parse(fs.readFileSync(metricsPath, "utf-8")) as {
          modelTokens?: { prompt: number; completion: number; costUsd: number | null; costKind?: string; unknownCost?: boolean } | null;
          decisionCount?: number;
          attemptCount?: number;
        })
      : null;
    const modelEvents = events.filter((e) => e.type === "model.decision");
    const decisions = modelEvents.reduce((sum, e) => sum + (e.type === "model.decision" ? e.modelCalls : 0), 0) || (metrics?.decisionCount ?? run.modelCallsCount);
    const attempts = modelEvents.reduce((sum, e) => sum + (e.type === "model.decision" ? e.attempts : 0), 0) || (metrics?.attemptCount ?? run.modelCallsCount);
    const artifacts = service.store.listArtifacts(run.runId);
    const observations = events.filter((e) => e.type === "observation.captured").length;
    const queueMs = run.startedAt ? Math.max(0, Date.parse(run.startedAt) - Date.parse(run.createdAt)) : null;
    const browserReadyMs = firstObservation ? Math.max(0, firstObservation.tMs) : null;
    const firstActionMs = firstIntent ? Math.max(0, firstIntent.tMs) : null;
    const elapsed = run.elapsedWallMs || wallFromClient;
    const result: TrialResult = {
      trial,
      state: run.state,
      verdict: run.verdict,
      stopReason: run.stopReason,
      goalVerification: run.goalVerification ?? null,
      elapsedWallMs: elapsed,
      actionsCount: run.actionsCount,
      modelCallsCount: run.modelCallsCount,
      decisions,
      attempts,
      actionsPerMinute: elapsed > 0 ? Number(((run.actionsCount / elapsed) * 60000).toFixed(2)) : null,
      queueMs,
      browserReadyMs,
      firstActionMs,
      inputDispatch: summarizeNumbers(dispatchMs),
      modelLatency: summarizeNumbers(modelLatencies),
      frameCapture: summarizeNumbers(captureMs),
      frameEncode: summarizeNumbers(encodeMs),
      modelInputBytes: inputBytes,
      frameBytesMax,
      tokens: metrics?.modelTokens
        ? {
            prompt: metrics.modelTokens.prompt,
            completion: metrics.modelTokens.completion,
            costUsd: metrics.modelTokens.costUsd,
            costKind: metrics.modelTokens.costKind ?? null,
            unknownCost: metrics.modelTokens.unknownCost ?? metrics.modelTokens.costUsd === null,
          }
        : null,
      artifacts: artifacts.length,
      findings: service.listFindings(run.runId, { limit: 50 }).findings.length,
      observations,
      falsePass: run.verdict === "passed" && run.goalVerification !== "verified_pass",
      verifiedGoal: run.goalVerification === "verified_pass",
    };
    void cold;
    void runStarted;
    void timelinePath;
    return { result, mockStats: mockServer?.stats() ?? { requests: 0, inputBytes: 0 } };
  } finally {
    await worker.stop();
    service.close();
    await mockServer?.close();
    if (oldBin === undefined) delete process.env.GAMETESTER_OMP_BIN;
    else process.env.GAMETESTER_OMP_BIN = oldBin;
    if (oldArgs === undefined) delete process.env.GAMETESTER_OMP_ARGS;
    else process.env.GAMETESTER_OMP_ARGS = oldArgs;
  }
}

async function benchmarkProvider(provider: ProviderKind, args: Args) {
  const coldRuns: TrialResult[] = [];
  const warmRuns: TrialResult[] = [];
  let mockRequests = 0;
  let mockInputBytes = 0;
  for (let i = 0; i < args.cold; i++) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gqa-bench-${provider}-cold-`));
    try {
      const out = await runTrial(dir, provider, args, i + 1, true);
      coldRuns.push(out.result);
      mockRequests += out.mockStats.requests;
      mockInputBytes += out.mockStats.inputBytes;
    } finally {
      removeTempDir(dir);
    }
  }
  const warmDir = fs.mkdtempSync(path.join(os.tmpdir(), `gqa-bench-${provider}-warm-`));
  try {
    for (let i = 0; i < args.warm; i++) {
      const out = await runTrial(warmDir, provider, args, i + 1, false);
      warmRuns.push(out.result);
      mockRequests += out.mockStats.requests;
      mockInputBytes += out.mockStats.inputBytes;
    }
  } finally {
    removeTempDir(warmDir);
  }
  const all = [...coldRuns, ...warmRuns];
  const kind = provider.endsWith("-mock") ? "mock" : "real";
  return {
    provider,
    kind,
    note:
      kind === "mock"
        ? provider === "local-mock"
          ? "Local mock OpenAI-compatible HTTP endpoint with deterministic 15ms mock latency. NOT a real model benchmark."
          : "Protocol-faithful mock OMP RPC child with deterministic 15ms mock latency. NOT real OMP/model performance."
        : "Opt-in real provider run using explicit configured model/endpoint; reported tokens/cost distinguish actual, estimate and unknown.",
    cold: { trials: coldRuns, elapsedMs: summarizeNumbers(coldRuns.map((r) => r.elapsedWallMs)) },
    warm: { trials: warmRuns, elapsedMs: summarizeNumbers(warmRuns.map((r) => r.elapsedWallMs)) },
    aggregate: {
      trials: all.length,
      elapsedMs: summarizeNumbers(all.map((r) => r.elapsedWallMs)),
      actionsPerMinute: summarizeNumbers(all.flatMap((r) => (r.actionsPerMinute === null ? [] : [r.actionsPerMinute]))),
      modelLatencyMedianMs: summarizeNumbers(all.flatMap((r) => (r.modelLatency.median === null ? [] : [r.modelLatency.median]))),
      modelLatencyP95Ms: summarizeNumbers(all.flatMap((r) => (r.modelLatency.p95 === null ? [] : [r.modelLatency.p95]))),
      modelInputBytes: summarizeNumbers(all.map((r) => r.modelInputBytes)),
      decisions: summarizeNumbers(all.map((r) => r.decisions)),
      attempts: summarizeNumbers(all.map((r) => r.attempts)),
      actions: summarizeNumbers(all.map((r) => r.actionsCount)),
      verifiedGoalTrials: all.filter((r) => r.verifiedGoal).length,
      falsePassTrials: all.filter((r) => r.falsePass).length,
      evidenceCompleteTrials: all.filter((r) => r.observations > 0 && r.artifacts > 0).length,
    },
    mockTransport: provider === "local-mock" ? { requests: mockRequests, inputBytes: mockInputBytes } : undefined,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const results = [];
  for (const provider of args.providers) {
    process.stderr.write(`[benchmark] provider=${provider} cold=${args.cold} warm=${args.warm}\n`);
    results.push(await benchmarkProvider(provider, args));
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf-8")) as {
    version?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    tool: "gameplay-qa provider benchmark",
    toolVersion: pkg.version ?? "0.0.0",
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      playwright: pkg.dependencies?.["playwright"] ?? pkg.devDependencies?.["playwright"] ?? null,
      chromium: chromiumVersion(),
      omp: ompVersion(),
    },
    fixture: {
      scenario: "bench-explore",
      seed: 0,
      device: "desktop 1440x900 DPR1 (Chromium headless)",
      goal: "Click Start and reach the Level 2 status text",
      terminalVerifier: { type: "textVisible", text: "Level 2" },
      limits: { maxWallMs: 120000, maxActions: 10, maxModelCalls: 6, maxModelAttempts: 8 },
      observationMode: "visual-only",
    },
    providers: results,
  };
  const text = JSON.stringify(report, null, 2);
  if (args.out) {
    fs.writeFileSync(args.out, text + "\n", "utf-8");
    process.stderr.write(`[benchmark] wrote ${args.out}\n`);
  } else {
    process.stdout.write(text + "\n");
  }
}

await main();
