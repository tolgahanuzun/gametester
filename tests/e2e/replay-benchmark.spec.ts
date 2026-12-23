import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RouteSchema } from "../../src/contracts/manifest.js";
import { PlaytestService } from "../../src/runner/service.js";
import { startWorker } from "../../src/runner/worker.js";
import { isTerminalState } from "../../src/contracts/run.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

async function waitRun(service: PlaytestService, runId: string, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = service.getRun(runId);
    if (isTerminalState(run.state)) return run;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Run ${runId} timed out`);
}

function writeFixture(dir: string, extraScenario?: Record<string, unknown>) {
  const siteDir = path.join(dir, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(
    path.join(siteDir, "index.html"),
    `<!doctype html><html><body style="margin:0">
      <button id="btn" style="position:fixed;left:0;top:0;width:120px;height:60px"
        onclick="this.textContent='CLICKED';window.__QA_PROBE__={screen:'played',clicked:true};">Start</button>
      <script>window.__QA_PROBE__={screen:'menu',clicked:false};</script>
    </body></html>`,
    "utf-8",
  );
  const manifestPath = path.join(dir, "qa.yaml");
  const scenarios = [
    {
      id: "record-src",
      targetId: "web",
      mode: "replay",
      profile: "desktop",
      preset: "fast",
      observationMode: "fixture",
      terminalPostcondition: { type: "textVisible", text: "CLICKED" },
      steps: [
        {
          action: { kind: "tap", at: { x: 0.05, y: 0.05 } },
          description: "Click Start",
        },
      ],
    },
    ...(extraScenario ? [extraScenario] : []),
  ];
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      projectId: "replay-bench",
      name: "Replay Bench",
      targets: [{ id: "web", type: "static-dir", dir: siteDir }],
      presets: [{ id: "fast", maxWallMs: 30000, maxActions: 10, maxModelCalls: 0 }],
      scenarios,
    }),
    "utf-8",
  );
  return { manifestPath, siteDir };
}

describe("Issue #5 guarded fast replay and 3-cold/3-warm benchmark", () => {
  it("exports a recorded route, replays it in Chromium with zero model calls, and rejects failing postconditions", async () => {
    const dir = tempDir("gqa-replay-e2e-");
    dirs.push(dir);
    const { manifestPath } = writeFixture(dir);
    const service = new PlaytestService({ dataDir: dir });
    const worker = startWorker({ dataDir: dir, pollMs: 50, headless: true });
    try {
      service.registerProject(manifestPath);
      const recStart = service.startRun({ projectId: "replay-bench", scenarioId: "record-src", presetId: "fast" });
      const recRun = await waitRun(service, recStart.run.runId);
      expect(recRun.verdict).toBe("passed");
      expect(recRun.modelCallsCount).toBe(0);

      // Export recorded route and validate strict RouteSchema
      const exported = service.exportRunAsRoute(recRun.runId);
      expect(RouteSchema.safeParse(exported.route).success).toBe(true);
      expect(exported.route.steps.length).toBeGreaterThanOrEqual(1);

      // Re-register with the exported route + a failing postcondition scenario
      const routePath = path.join(dir, "exported-route.json");
      fs.writeFileSync(routePath, JSON.stringify(exported.route), "utf-8");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
      manifest.scenarios.push({
        id: "replay-exported",
        targetId: "web",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "textVisible", text: "CLICKED" },
        route: routePath,
      });
      manifest.scenarios.push({
        id: "replay-bad-post",
        targetId: "web",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        steps: [
          {
            action: { kind: "tap", at: { x: 0.05, y: 0.05 } },
            description: "Click Start expecting impossible state",
            postcondition: { type: "textVisible", text: "IMPOSSIBLE_TEXT" },
          },
        ],
      });
      fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf-8");
      service.registerProject(manifestPath);

      // Replay exported route
      const r1 = service.startRun({ projectId: "replay-bench", scenarioId: "replay-exported", presetId: "fast" });
      const r1Done = await waitRun(service, r1.run.runId);
      expect(r1Done.verdict).toBe("passed");
      expect(r1Done.modelCallsCount).toBe(0);

      // Failing postcondition must NOT produce a false PASS
      const r2 = service.startRun({ projectId: "replay-bench", scenarioId: "replay-bad-post", presetId: "fast" });
      const r2Done = await waitRun(service, r2.run.runId);
      expect(r2Done.verdict).not.toBe("passed");
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90_000);

  it("measures 3 cold and 3 warm replay trials with median and p95", async () => {
    const coldMs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const dir = tempDir(`gqa-cold-${i}-`);
      dirs.push(dir);
      const { manifestPath } = writeFixture(dir);
      const service = new PlaytestService({ dataDir: dir });
      const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
      try {
        service.registerProject(manifestPath);
        const t0 = Date.now();
        const s = service.startRun({ projectId: "replay-bench", scenarioId: "record-src", presetId: "fast" });
        const done = await waitRun(service, s.run.runId);
        expect(done.verdict).toBe("passed");
        coldMs.push(Date.now() - t0);
      } finally {
        await worker.stop();
        service.close();
      }
    }

    const warmMs: number[] = [];
    const warmDir = tempDir("gqa-warm-");
    dirs.push(warmDir);
    const { manifestPath: warmManifest } = writeFixture(warmDir);
    const warmService = new PlaytestService({ dataDir: warmDir });
    const warmWorker = startWorker({ dataDir: warmDir, pollMs: 40, headless: true });
    try {
      warmService.registerProject(warmManifest);
      for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        const s = warmService.startRun({ projectId: "replay-bench", scenarioId: "record-src", presetId: "fast" });
        const done = await waitRun(warmService, s.run.runId);
        expect(done.verdict).toBe("passed");
        warmMs.push(Date.now() - t0);
      }
    } finally {
      await warmWorker.stop();
      warmService.close();
    }

    console.log(
      `[replay-benchmark] cold=${JSON.stringify(coldMs)} median=${percentile(coldMs, 50)}ms p95=${percentile(coldMs, 95)}ms | warm=${JSON.stringify(warmMs)} median=${percentile(warmMs, 50)}ms p95=${percentile(warmMs, 95)}ms`,
    );
    expect(coldMs).toHaveLength(3);
    expect(warmMs).toHaveLength(3);
  }, 120_000);
});
