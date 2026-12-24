import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import type { Observation } from "../../src/contracts/observation.js";
import { evaluatePostcondition } from "../../src/drivers/chromium/readiness.js";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import { removeDir, startTestWorker, tempDir, waitForTerminal } from "../helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function obs(overrides: Partial<Observation> = {}): Observation {
  return {
    observationId: "obs_a",
    runId: "run_x",
    seq: 1,
    capturedAt: new Date().toISOString(),
    viewportCss: { width: 400, height: 300 },
    imagePixels: { width: 400, height: 300 },
    screenshotRelPath: null,
    fullPngRelPath: null,
    url: "http://127.0.0.1:1/",
    title: "Canvas",
    textSummary: "",
    interactiveCount: 0,
    visualHash: "0000000000000000",
    probe: null,
    ...overrides,
  };
}

function samples(value: number): Uint8Array {
  return new Uint8Array(32 * 32).fill(value);
}

describe("pixelChanged transition helper", () => {
  it("never treats identical or missing samples as a change", async () => {
    const pc = { type: "pixelChanged" as const, minRatio: 0.01 };
    const missing = await evaluatePostcondition(
      {} as never,
      pc,
      { before: obs(), after: obs(), pixelSampleBefore: null, pixelSampleAfter: null, consoleErrorCount: 0 },
      undefined,
    );
    expect(missing.ok).toBe(false);
    const same = await evaluatePostcondition(
      {} as never,
      pc,
      { before: obs(), after: obs({ observationId: "obs_b" }), pixelSampleBefore: samples(10), pixelSampleAfter: samples(10), consoleErrorCount: 0 },
      undefined,
    );
    expect(same.ok).toBe(false);
    const different = await evaluatePostcondition(
      {} as never,
      pc,
      { before: obs(), after: obs({ observationId: "obs_b" }), pixelSampleBefore: samples(10), pixelSampleAfter: samples(240), consoleErrorCount: 0 },
      undefined,
    );
    expect(different.ok).toBe(true);
    expect(different.detail).toContain("pixel diff ratio");
  });
});

function writeSite(dir: string): string {
  const site = path.join(dir, "site");
  fs.mkdirSync(site, { recursive: true });
  fs.writeFileSync(
    path.join(site, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#000">
      <canvas id="c" width="400" height="200" style="position:fixed;left:0;top:120px"></canvas>
      <button id="go" style="position:fixed;left:0;top:0;width:200px;height:100px;font-size:20px">Start</button>
      <script>
        const ctx = document.getElementById('c').getContext('2d');
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 400, 200);
        window.__GAME_QA_PROBE__ = { screen: "menu" };
        document.getElementById('go').addEventListener('click', function () {
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 400, 200);
          window.__GAME_QA_PROBE__ = { screen: "clicked" };
          document.getElementById('go').textContent = 'CLICKED';
        });
      </script>
    </body></html>`,
    "utf-8",
  );
  return site;
}

const TAP_START = { kind: "tap", at: { x: 0.0694, y: 0.0556 } } as const;

function writeManifest(dir: string, site: string): string {
  const manifestPath = path.join(dir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify({
    version: 1,
    projectId: "canvas-terminal",
    name: "Canvas Terminal",
    presets: [{ id: "fast", maxWallMs: 20000, maxActions: 4, maxModelCalls: 0, maxArtifactBytes: 10_000_000, maxIdleMs: 5000 }],
    targets: [{ id: "site", type: "static-dir", dir: site, entry: "index.html" }],
    scenarios: [
      {
        id: "pixel-terminal",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "pixelChanged", minRatio: 0.01 },
        steps: [{ action: TAP_START, description: "tap start" }],
      },
      {
        id: "pixel-route-inferred",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        steps: [{
          action: TAP_START,
          description: "tap start (pixel edge only)",
          postcondition: { type: "pixelChanged", minRatio: 0.01 },
        }],
      },
      {
        id: "probe-fail",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "probe", path: "screen", op: "eq", value: "never" },
        steps: [{ action: TAP_START, description: "tap start" }],
      },
      {
        id: "probe-pass",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "probe", path: "screen", op: "eq", value: "clicked" },
        steps: [{ action: TAP_START, description: "tap start" }],
      },
      {
        id: "pixel-same-frame",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "pixelChanged", minRatio: 0.5 },
        steps: [{ action: { kind: "wait", durationMs: 120 }, description: "wait without change" }],
      },
      {
        id: "dispatch-but-no-progress",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "probe", path: "screen", op: "eq", value: "clicked" },
        steps: [{ action: { kind: "tap", at: { x: 0.9, y: 0.9 } }, description: "tap empty area" }],
      },
    ],
  }), "utf-8");
  return manifestPath;
}

describe("persisted terminal verification verdicts", () => {
  it("treats pixelChanged as a transition check only: changed frame does not yield a verified PASS", async () => {
    const dir = tempDir("gqa-canvas-terminal-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const service = new PlaytestService({ dataDir: dir });
    const worker: WorkerHandle = startTestWorker(dir);
    cleanups.push(async () => {
      await worker.stop();
      service.close();
    });
    service.registerProject(writeManifest(dir, site));

    // Direct transition check with distinct frames passes...
    const pixelRun = await waitForTerminal(service, service.startRun({ projectId: "canvas-terminal", scenarioId: "pixel-terminal" }).run.runId, 45000);
    expect(pixelRun.state).toBe("completed");
    expect(pixelRun.verdict).toBe("partial");
    expect(pixelRun.goalVerification).toBe("not_verified");
    expect(pixelRun.stopReason).toBe("goal_completed");
    const pixelReport = fs.readFileSync(path.join(dir, "runs", pixelRun.runId, "report.md"), "utf-8");
    expect(pixelReport).toContain("Goal verification:** not_verified");
    expect(pixelReport).toContain("transition-only (not terminal proof)");
    const pixelTimeline = service.getTimeline(pixelRun.runId);
    const stopped = pixelTimeline.find((e) => e.type === "run.stopped");
    expect(stopped && stopped.type === "run.stopped" ? stopped.goalVerification : null).toBe("not_verified");

    // ...but an inferred final route postcondition of type pixelChanged is still not a terminal goal.
    const inferred = await waitForTerminal(service, service.startRun({ projectId: "canvas-terminal", scenarioId: "pixel-route-inferred" }).run.runId, 45000);
    expect(inferred.state).toBe("completed");
    expect(inferred.verdict).toBe("partial");
    expect(inferred.goalVerification).toBe("not_verified");

    // Identical/slow frame: transition-only check cannot pass the goal either.
    const same = await waitForTerminal(service, service.startRun({ projectId: "canvas-terminal", scenarioId: "pixel-same-frame" }).run.runId, 45000);
    expect(same.state).toBe("completed");
    expect(same.verdict).toBe("partial");
    expect(same.goalVerification).toBe("not_verified");
  }, 90000);

  it("records verified_fail when an independent goal verifier fails after a dispatched action", async () => {
    const dir = tempDir("gqa-canvas-fail-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const service = new PlaytestService({ dataDir: dir });
    const worker: HttpWorker = startTestWorker(dir);
    cleanups.push(async () => {
      await worker.stop();
      service.close();
    });
    service.registerProject(writeManifest(dir, site));
    const fail = await waitForTerminal(service, service.startRun({ projectId: "canvas-terminal", scenarioId: "probe-fail" }).run.runId, 45000);
    expect(fail.state).toBe("completed");
    expect(fail.verdict).toBe("partial");
    expect(fail.goalVerification).toBe("verified_fail");
    expect(fail.stopReason).toBe("goal_completed");
    const failReport = fs.readFileSync(path.join(dir, "runs", fail.runId, "report.md"), "utf-8");
    expect(failReport).toContain("Goal verification:** verified_fail");
    const failFindings = service.listFindings(fail.runId, { limit: 50 }).findings;
    expect(failFindings.some((f) => f.title.includes("probe.screen"))).toBe(true);

    const noProgress = await waitForTerminal(service, service.startRun({ projectId: "canvas-terminal", scenarioId: "dispatch-but-no-progress" }).run.runId, 45000);
    expect(noProgress.state).toBe("completed");
    expect(noProgress.verdict).toBe("partial");
    expect(noProgress.goalVerification).toBe("verified_fail");
    expect(noProgress.actionsCount).toBe(1);
    const manifestJson = JSON.parse(fs.readFileSync(path.join(dir, "runs", noProgress.runId, "manifest.json"), "utf-8")) as {
      run: { goalVerification: string };
    };
    expect(manifestJson.run.goalVerification).toBe("verified_fail");

    const pass = await waitForTerminal(service, service.startRun({ projectId: "canvas-terminal", scenarioId: "probe-pass" }).run.runId, 45000);
    expect(pass.state).toBe("completed");
    expect(pass.verdict).toBe("passed");
    expect(pass.goalVerification).toBe("verified_pass");
    expect(pass.stopReason).toBe("goal_completed");
  }, 90000);
});

type HttpWorker = WorkerHandle;
