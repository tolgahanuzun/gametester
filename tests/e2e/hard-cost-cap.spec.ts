import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import {
  removeDir,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function writeSite(dir: string): string {
  const site = path.join(dir, "site");
  fs.mkdirSync(site, { recursive: true });
  fs.writeFileSync(
    path.join(site, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#111;color:#fff">
      <button id="go" style="position:fixed;left:0;top:0;width:50vw;height:30vh">Start</button>
      <div id="status" style="position:fixed;left:0;top:35vh;font-size:24px">Menu</div>
    </body></html>`,
    "utf-8",
  );
  return site;
}

async function startCostMock(
  handler: (count: number) => { status?: number; headers?: Record<string, string>; body: unknown },
): Promise<{ url: string; requests: () => number }> {
  let count = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      count++;
      const reply = handler(count);
      res.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        ...(reply.headers ?? {}),
      });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("cost mock bind failed");
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${addr.port}/v1`, requests: () => count };
}

function writeManifest(dir: string, site: string, preset: Record<string, unknown> = {}): string {
  const manifestPath = path.join(dir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify({
    version: 1,
    projectId: "hard-cost-cap",
    name: "Hard Cost Cap",
    presets: [{
      id: "explore",
      maxWallMs: 20000,
      maxActions: 5,
      maxModelCalls: 5,
      maxModelAttempts: 8,
      maxCostUsd: 0.01,
      maxArtifactBytes: 10_000_000,
      maxIdleMs: 10000,
      ...preset,
    }],
    targets: [{ id: "site", type: "static-dir", dir: site, entry: "index.html" }],
    scenarios: [{
      id: "explore-site",
      targetId: "site",
      mode: "explore",
      profile: "desktop",
      preset: "explore",
      goal: "Keep trying",
      observationMode: "visual-only",
    }],
  }), "utf-8");
  return manifestPath;
}

function writeStudio(dir: string, mockUrl: string, contextSize = 6000): void {
  fs.writeFileSync(path.join(dir, "agent-config.json"), JSON.stringify({
    language: "en",
    provider: "openai-compat",
    baseUrl: mockUrl,
    model: "mock-vlm",
    contextSize,
    inputPrice: 1,
    outputPrice: 1,
    allowExternalModel: false,
  }), "utf-8");
}

async function runWithMock(
  name: string,
  handler: (count: number) => { status?: number; headers?: Record<string, string>; body: unknown },
  preset: Record<string, unknown> = {},
) {
  const dir = tempDir(`gqa-hard-cap-${name}-`);
  cleanups.push(() => removeDir(dir));
  const site = writeSite(dir);
  const mock = await startCostMock(handler);
  writeStudio(dir, mock.url);
  const manifest = writeManifest(dir, site, preset);
  const service = new PlaytestService({ dataDir: dir });
  cleanups.push(() => service.close());
  service.registerProject(manifest);
  const worker = startTestWorker(dir);
  cleanups.push(() => worker.stop());
  const started = service.startRun({ projectId: "hard-cost-cap", scenarioId: "explore-site" });
  const run = await waitForTerminal(service, started.run.runId, 45000);
  const runDir = path.join(dir, "runs", run.runId);
  const metrics = JSON.parse(fs.readFileSync(path.join(runDir, "metrics.json"), "utf-8")) as {
    decisionCount: number;
    attemptCount: number;
    modelTokens: {
      costUsd: number | null;
      costKind: string;
      unknownCost?: boolean;
      reservedCostUsd?: number;
      unresolvedCostUsd?: number;
    } | null;
  };
  const report = fs.readFileSync(path.join(runDir, "report.md"), "utf-8");
  return { run, metrics, report, requests: mock.requests() };
}

// Max one-request reservation: (contextSize 6000 + maxOutputTokens 2048) * price 1/1M = 0.008048 USD.
describe("hard cost cap reservation and settlement through the executor", () => {
  it("preserves known spend across successive resumes even when metrics are unavailable", async () => {
    const dir = tempDir("gqa-hard-cap-chain-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const plan = { plan: [{ action: { kind: "tap", at: { x: 0.25, y: 0.15 } } }], done: false, confidence: 0.9 };
    const mock = await startCostMock(() => ({
      body: {
        choices: [{ message: { content: JSON.stringify(plan) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      },
    }));
    writeStudio(dir, mock.url);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(writeManifest(dir, site, { maxWallMs: 120000, maxIdleMs: 120000 }));
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const started = service.startRun({ projectId: "hard-cost-cap", scenarioId: "explore-site" });
    let run = await waitForTerminal(service, started.run.runId, 45000);
    expect(run.stopReason).toBe("cost_limit");
    expect(mock.requests()).toBe(2);
    for (let index = 0; index < 2; index++) {
      const metricsPath = path.join(dir, "runs", run.runId, "metrics.json");
      if (index === 0) fs.rmSync(metricsPath);
      else fs.writeFileSync(metricsPath, "{");
      const resumed = service.startRun({
        projectId: "hard-cost-cap", scenarioId: "explore-site", resumeFromRunId: run.runId,
      });
      run = await waitForTerminal(service, resumed.run.runId, 45000);
      expect(run.stopReason).toBe("cost_limit");
      expect(mock.requests()).toBe(2);
      const metrics = JSON.parse(fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8"));
      expect(metrics.modelTokens.costUsd).toBeCloseTo(0.003, 10);
    }
  }, 120000);

  it("settles successful requests and blocks the next request once cap - known < maximum request cost", async () => {
    const plan = { plan: [{ action: { kind: "tap", at: { x: 0.25, y: 0.15 } } }], done: false, confidence: 0.9 };
    const result = await runWithMock("success", () => ({
      body: {
        choices: [{ message: { content: JSON.stringify(plan) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      },
    }));
    // Each settled call costs 0.0015; 2 calls = 0.003 known. Third reservation 0.008048 -> 0.011048 > 0.01.
    expect(result.requests).toBe(2);
    expect(result.run.stopReason).toBe("cost_limit");
    expect(result.run.state).toBe("completed");
    expect(result.run.verdict).toBe("partial");
    expect(result.metrics.attemptCount).toBe(2);
    expect(result.metrics.decisionCount).toBe(2);
    expect(result.metrics.modelTokens).not.toBeNull();
    expect(result.metrics.modelTokens?.costUsd).toBeCloseTo(0.003, 10);
    expect(result.metrics.modelTokens?.costKind).toBe("estimate");
    expect(result.metrics.modelTokens?.unknownCost).toBe(false);
    expect(result.metrics.modelTokens?.reservedCostUsd).toBe(0);
    expect(result.metrics.modelTokens?.unresolvedCostUsd).toBe(0);
    expect(result.report).toContain("reservedCostUsd=0");
  }, 60000);

  it("keeps a 429 attempt reservation unresolved and refuses the retry before another HTTP request", async () => {
    const result = await runWithMock("429", (count) => ({
      status: count === 1 ? 429 : 200,
      headers: count === 1 ? { "retry-after": "0" } : {},
      body: count === 1
        ? { error: "rate limited" }
        : { choices: [{ message: { content: JSON.stringify({ plan: [], done: true }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
    }));
    expect(result.requests).toBe(1);
    expect(result.run.stopReason).toBe("cost_limit");
    expect(result.metrics.attemptCount).toBe(1);
    expect(result.metrics.decisionCount).toBe(0);
    expect(result.metrics.modelTokens?.costUsd).toBeNull();
    expect(result.metrics.modelTokens?.costKind).toBe("unknown");
    expect(result.metrics.modelTokens?.unknownCost).toBe(true);
    expect(result.metrics.modelTokens?.reservedCostUsd).toBe(0);
    expect(result.metrics.modelTokens?.unresolvedCostUsd).toBeCloseTo(0.008048, 9);
    expect(result.report).toContain("unresolvedCostUsd=0.008048");
    expect(result.report).toContain("unknownCost=true");
  }, 60000);

  it("does not assume zero cost when a 200 response omits usage and blocks the next paid request", async () => {
    const plan = { plan: [{ action: { kind: "tap", at: { x: 0.25, y: 0.15 } } }], done: false, confidence: 0.9 };
    const result = await runWithMock("no-usage", () => ({
      body: { choices: [{ message: { content: JSON.stringify(plan) } }] },
    }));
    expect(result.requests).toBe(1);
    expect(result.run.stopReason).toBe("cost_limit");
    expect(result.metrics.attemptCount).toBe(1);
    expect(result.metrics.decisionCount).toBe(1);
    expect(result.metrics.modelTokens?.costUsd).toBeNull();
    expect(result.metrics.modelTokens?.costKind).toBe("unknown");
    expect(result.metrics.modelTokens?.unknownCost).toBe(true);
    expect(result.metrics.modelTokens?.unresolvedCostUsd).toBeCloseTo(0.008048, 9);
  }, 60000);

  it("resume preserves unresolved hard-cap spend and makes no new paid request when the frozen cap cannot cover it", async () => {
    const dir = tempDir("gqa-hard-cap-resume-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const mock = await startCostMock(() => ({
      status: 429,
      headers: { "retry-after": "0" },
      body: { error: "rate limited" },
    }));
    writeStudio(dir, mock.url);
    const manifest = writeManifest(dir, site);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const started = service.startRun({ projectId: "hard-cost-cap", scenarioId: "explore-site" });
    const firstRun = await waitForTerminal(service, started.run.runId, 45000);
    expect(firstRun.stopReason).toBe("cost_limit");
    expect(mock.requests()).toBe(1);
    const firstMetrics = JSON.parse(
      fs.readFileSync(path.join(dir, "runs", firstRun.runId, "metrics.json"), "utf-8"),
    ) as { modelTokens: { unresolvedCostUsd?: number } };
    expect(firstMetrics.modelTokens.unresolvedCostUsd).toBeCloseTo(0.008048, 9);

    const resumed = service.startRun({
      projectId: "hard-cost-cap",
      scenarioId: "explore-site",
      resumeFromRunId: firstRun.runId,
    });
    const resumedRun = await waitForTerminal(service, resumed.run.runId, 45000);
    expect(resumedRun.state).toBe("completed");
    expect(resumedRun.stopReason).toBe("cost_limit");
    expect(mock.requests()).toBe(1);
    const resumedMetrics = JSON.parse(
      fs.readFileSync(path.join(dir, "runs", resumedRun.runId, "metrics.json"), "utf-8"),
    ) as {
      attemptCount: number;
      decisionCount: number;
      modelTokens: { costUsd: number | null; unknownCost?: boolean; unresolvedCostUsd?: number };
    };
    expect(resumedMetrics.attemptCount).toBe(1);
    expect(resumedMetrics.decisionCount).toBe(0);
    expect(resumedMetrics.modelTokens.costUsd).toBeNull();
    expect(resumedMetrics.modelTokens.unknownCost).toBe(true);
    expect(resumedMetrics.modelTokens.unresolvedCostUsd).toBeCloseTo(0.008048, 9);
  }, 60000);

  it("keeps hard cost budgets independent across parallel batch runs", async () => {
    const dir = tempDir("gqa-hard-cap-parallel-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const plan = { plan: [{ action: { kind: "tap", at: { x: 0.25, y: 0.15 } } }], done: false, confidence: 0.9 };
    const mock = await startCostMock(() => ({
      body: {
        choices: [{ message: { content: JSON.stringify(plan) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      },
    }));
    writeStudio(dir, mock.url);
    const manifest = writeManifest(dir, site);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const worker = startTestWorker(dir, { concurrency: 2 });
    cleanups.push(() => worker.stop());
    const batch = service.startRunBatch({
      projectId: "hard-cost-cap",
      scenarioId: "explore-site",
      profileIds: ["desktop", "mobile-portrait"],
    });
    expect(batch.runs).toHaveLength(2);
    const completed = await Promise.all(
      batch.runs.map((r) => waitForTerminal(service, r.runId, 60000)),
    );
    expect(mock.requests()).toBe(4);
    for (const run of completed) {
      expect(run.state).toBe("completed");
      expect(run.stopReason).toBe("cost_limit");
      const metrics = JSON.parse(
        fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8"),
      ) as {
        attemptCount: number;
        decisionCount: number;
        modelTokens: { costUsd: number | null; unresolvedCostUsd?: number };
      };
      expect(metrics.attemptCount).toBe(2);
      expect(metrics.decisionCount).toBe(2);
      expect(metrics.modelTokens.costUsd).toBeCloseTo(0.003, 10);
      expect(metrics.modelTokens.unresolvedCostUsd).toBe(0);
    }
  }, 60000);
});
