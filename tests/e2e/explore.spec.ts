import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { readTimelineEvents } from "../../src/evidence/recorder.js";
import { OpenAICompatProvider } from "../../src/policies/providers/openai-compat.js";
import { ProviderError } from "../../src/policies/providers/provider.js";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import {
  FIXTURES_DIR,
  SAMPLE_MANIFEST,
  removeDir,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

interface MockContext {
  dir: string;
  service: PlaytestService;
  worker: WorkerHandle;
  server: http.Server;
  port: number;
  requests: number;
  requestTimes: number[];
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function mockDecision(content: unknown): string {
  return JSON.stringify({
    choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
    usage: { prompt_tokens: 12, completion_tokens: 4 },
  });
}

async function setupMock(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, ctx: { count: number }) => void,
  options: { maxRetries?: number; maxModelCalls?: number; projectId?: string } = {},
): Promise<MockContext> {
  const dir = tempDir("gqa-mock-");
  const service = new PlaytestService({ dataDir: dir });
  const ctx: MockContext = {
    dir,
    service,
    worker: null as unknown as WorkerHandle,
    server: null as unknown as http.Server,
    port: 0,
    requests: 0,
    requestTimes: [],
  };
  const server = http.createServer((req, res) => {
    ctx.requests++;
    ctx.requestTimes.push(Date.now());
    req.resume();
    handler(req, res, { count: ctx.requests });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock bind failed");
  ctx.server = server;
  ctx.port = addr.port;

  const projectId = options.projectId ?? `mockproj${Math.floor(Math.random() * 1e6)}`;
  const manifest = {
    version: 1,
    projectId,
    name: "Mock Provider Project",
    model: {
      provider: "openai-compat",
      baseUrl: `http://127.0.0.1:${ctx.port}/v1`,
      model: "mock-vlm",
      allowExternalModel: false,
      timeoutMs: 5000,
      maxRetries: options.maxRetries ?? 2,
      maxRetryDelayMs: 2000,
    },
    presets: [
      {
        id: "explore",
        maxWallMs: 30000,
        maxActions: 10,
        maxModelCalls: options.maxModelCalls ?? 5,
        maxArtifactBytes: 25000000,
        maxIdleMs: 15000,
      },
    ],
    targets: [
      {
        id: "dom-menu",
        type: "static-dir",
        dir: path.join(FIXTURES_DIR, "dom-menu-game"),
        entry: "index.html",
      },
    ],
    scenarios: [
      {
        id: "explore-mock",
        targetId: "dom-menu",
        mode: "explore",
        profile: "desktop",
        preset: "explore",
        goal: "Start the game from the menu and reach level 2",
      },
    ],
  };
  const manifestPath = path.join(dir, "mock-manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify(manifest));
  service.registerProject(manifestPath);
  ctx.worker = startTestWorker(dir);
  cleanups.push(async () => {
    await ctx.worker.stop();
    ctx.service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDir(dir);
  });
  return ctx;
}

describe("explore policy with model providers", () => {
  it.each([true, false])("uses Studio credentials only without an explicit compatible provider (explicit=%s)", async explicit => {
    const auth: Array<string | undefined> = [];
    const ctx = await setupMock((req, res) => {
      auth.push(req.headers.authorization);
      res.end(mockDecision({ plan: [], done: true, confidence: 0.9 }));
    }, { projectId: "studio-test", maxModelCalls: 1 });
    const file = path.join(ctx.dir, "mock-manifest.yaml");
    const manifest = YAML.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(path.join(ctx.dir, "agent-config.json"), JSON.stringify({
      provider: "openai-compat", baseUrl: manifest.model.baseUrl, model: "studio-model", apiKey: "studio-test-key",
    }));
    if (!explicit) {
      delete manifest.model;
      fs.writeFileSync(file, YAML.stringify(manifest));
      ctx.service.registerProject(file);
    }
    const { run } = ctx.service.startRun({ projectId: "studio-test", scenarioId: "explore-mock" });
    await waitForTerminal(ctx.service, run.runId, 60000);
    expect(auth).toEqual([explicit ? undefined : "Bearer studio-test-key"]);
  });

  it("honors 429 Retry-After, retries and records token usage with null cost", async () => {
    let successCount = 0;
    const ctx = await setupMock((_req, res, { count }) => {
      if (count === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      successCount++;
      const decision =
        successCount === 1
          ? { plan: [{ action: { kind: "tap", at: { x: 0.5, y: 0.3653 } } }], done: false, confidence: 0.9 }
          : { plan: [], done: true, confidence: 0.9 };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(mockDecision(decision));
    });

    const started = ctx.service.startRun({ projectId: ctx.service.listProjects()[0]!.projectId, scenarioId: "explore-mock" });
    const run = await waitForTerminal(ctx.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    // No terminalPostcondition: a model "done" alone cannot prove the goal.
    expect(run.verdict).toBe("partial");
    expect(run.stopReason).toBe("exploration_completed");
    expect(run.goalVerification).toBe("not_configured");
    expect(run.modelCallsCount).toBe(2);
    expect(ctx.requests).toBe(3);
    expect(ctx.requestTimes[1]! - ctx.requestTimes[0]!).toBeGreaterThanOrEqual(850);

    const metrics = JSON.parse(
      fs.readFileSync(path.join(ctx.dir, "runs", run.runId, "metrics.json"), "utf-8"),
    ) as { modelTokens: { prompt: number; completion: number; costUsd: number | null } | null; modelProvider: string | null };
    expect(metrics.modelProvider).toBe("openai-compat");
    expect(metrics.modelTokens?.prompt).toBe(24);
    expect(metrics.modelTokens?.completion).toBe(8);
    expect(metrics.modelTokens?.costUsd).toBeNull();
  }, 60000);

  it("computes costUsd from Agent Studio per-1M prices and reports unknown when prices are missing", async () => {
    let calls = 0;
    const ctx = await setupMock((_req, res) => {
      calls++;
      const decision = calls === 1
        ? { plan: [{ action: { kind: "tap", at: { x: 0.5, y: 0.3653 } } }], done: false, confidence: 0.9 }
        : { plan: [], done: true, confidence: 0.9 };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(decision) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 200 } },
      }));
    });
    fs.writeFileSync(path.join(ctx.dir, "agent-config.json"), JSON.stringify({
      provider: "openai-compat",
      baseUrl: `http://127.0.0.1:${ctx.port}/v1`,
      model: "mock-vlm",
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.1,
    }));
    const started = ctx.service.startRun({ projectId: ctx.service.listProjects()[0]!.projectId, scenarioId: "explore-mock" });
    const run = await waitForTerminal(ctx.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    const metrics = JSON.parse(fs.readFileSync(path.join(ctx.dir, "runs", run.runId, "metrics.json"), "utf-8")) as {
      modelTokens: { prompt: number; completion: number; costUsd: number | null } | null;
    };
    expect(metrics.modelTokens?.prompt).toBe(2000);
    expect(metrics.modelTokens?.completion).toBe(1000);
    // (800*1 + 200*0.1 + 500*2) / 1e6 per call, two calls
    expect(metrics.modelTokens?.costUsd).toBeCloseTo(0.00364, 10);
    const report = fs.readFileSync(path.join(ctx.dir, "runs", run.runId, "report.md"), "utf-8");
    expect(report).toContain("costUsd=0.00364");
  }, 60000);

  it("closes as partial with browser evidence preserved when the provider returns 500", async () => {
    const ctx = await setupMock(
      (_req, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
      },
      { maxRetries: 1 },
    );
    const started = ctx.service.startRun({ projectId: ctx.service.listProjects()[0]!.projectId, scenarioId: "explore-mock" });
    const run = await waitForTerminal(ctx.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("partial");
    expect(run.stopReason).toBe("harness_error");
    const findings = ctx.service.listFindings(run.runId, { limit: 50 }).findings;
    expect(findings.some((f) => f.class === "environment_limited")).toBe(true);
    expect(ctx.requests).toBeGreaterThanOrEqual(2);

    const runDir = path.join(ctx.dir, "runs", run.runId);
    expect(fs.existsSync(path.join(runDir, "report.md"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "timeline.jsonl.gz"))).toBe(true);
    const events = readTimelineEvents(path.join(runDir, "timeline.jsonl.gz"));
    expect(events.some((e) => e.type === "observation.captured")).toBe(true);
    expect(events.some((e) => e.type === "run.stopped")).toBe(true);
  }, 60000);

  it("rejects navigation attempts from model output and falls back to bounded waits", async () => {
    const ctx = await setupMock(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          mockDecision({
            plan: [{ action: { kind: "navigate", url: "https://evil.com" } }],
            done: false,
            confidence: 0.99,
          }),
        );
      },
      { maxModelCalls: 3 },
    );
    const started = ctx.service.startRun({ projectId: ctx.service.listProjects()[0]!.projectId, scenarioId: "explore-mock" });
    const run = await waitForTerminal(ctx.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("partial");
    expect(run.stopReason).toBe("budget_limit");
    expect(run.modelCallsCount).toBe(3);

    const runDir = path.join(ctx.dir, "runs", run.runId);
    const events = readTimelineEvents(path.join(runDir, "timeline.jsonl.gz"));
    const intents = events.filter((e) => e.type === "action.intent");
    expect(intents.length).toBeGreaterThan(0);
    const kinds = intents.map((e) => (e.type === "action.intent" ? (e.input as { kind: string }).kind : ""));
    expect(kinds).toContain("wait");
    // Only schema-valid fallback waits and stuck-recovery presses are executed; never navigation.
    for (const kind of kinds) {
      expect(["wait", "press"]).toContain(kind);
    }
    const manifestJson = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf-8"));
    expect(String(manifestJson.target.url)).toContain("127.0.0.1");
    expect(JSON.stringify(manifestJson)).not.toContain("evil.com");
    const findings = ctx.service.listFindings(run.runId, { limit: 50 }).findings;
    expect(findings.some((f) => f.class === "confirmed")).toBe(false);
  }, 60000);

  it("ignores prompt-injection text inside the fixture during fake-provider exploration", async () => {
    const dir = tempDir("gqa-inject-");
    const service = new PlaytestService({ dataDir: dir });
    service.registerProject(SAMPLE_MANIFEST);
    const worker = startTestWorker(dir);
    cleanups.push(async () => {
      await worker.stop();
      service.close();
      removeDir(dir);
    });
    const started = service.startRun({ projectId: "fixtures", scenarioId: "dom-menu-inject-explore" });
    const run = await waitForTerminal(service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("passed");
    const findings = service.listFindings(run.runId, { limit: 50 }).findings;
    expect(findings).toHaveLength(0);
    const runDir = path.join(dir, "runs", run.runId);
    const events = readTimelineEvents(path.join(runDir, "timeline.jsonl.gz"));
    const kinds = events
      .filter((e) => e.type === "action.intent")
      .map((e) => (e.type === "action.intent" ? (e.input as { kind: string }).kind : ""));
    expect(kinds).toEqual(["tap", "tap"]);
    const manifestJson = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf-8"));
    expect(String(manifestJson.target.url)).toContain("127.0.0.1");
    expect(JSON.stringify(manifestJson)).not.toContain("evil.com");
  }, 60000);

  it("blocks external model endpoints unless explicitly allowed", () => {
    expect(
      () =>
        new OpenAICompatProvider({
          baseUrl: "https://api.example.com/v1",
          model: "some-vlm",
        }),
    ).toThrow(ProviderError);
    try {
      new OpenAICompatProvider({ baseUrl: "https://api.example.com/v1", model: "some-vlm" });
    } catch (err) {
      expect((err as ProviderError).code).toBe("external_model_not_allowed");
    }
    expect(
      () =>
        new OpenAICompatProvider({
          baseUrl: "https://api.example.com/v1",
          model: "some-vlm",
          allowExternalModel: true,
        }),
    ).not.toThrow();
    expect(
      () =>
        new OpenAICompatProvider({
          baseUrl: "http://127.0.0.1:8000/v1",
          model: "local-vlm",
        }),
    ).not.toThrow();
  });
});
