import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { readTimelineEvents } from "../../src/evidence/recorder.js";
import { RouteSchema } from "../../src/contracts/manifest.js";
import { PlaytestService } from "../../src/runner/service.js";
import { startWorker } from "../../src/runner/worker.js";
import { removeDir, tempDir, waitForTerminal } from "../helpers.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

const TAP_A = { kind: "tap", at: { x: 0.25, y: 0.1 } } as const;
const TAP_B = { kind: "tap", at: { x: 0.25, y: 0.3 } } as const;

function siteHtml(mode: "normal" | "changed-start" | "stuck"): string {
  const initialScreen = mode === "changed-start" ? "other" : "menu";
  const initialDraw = mode === "changed-start" ? "board(1);" : 'ctx.fillStyle = "#111"; ctx.fillRect(0, 0, 1440, 900);';
  const aHandler = mode === "stuck"
    ? "/* intentionally no state change */"
    : `window.__GAME_QA_PROBE__ = { screen: "mid" }; document.getElementById("status").textContent = "Mid"; board(0);`;
  return `<!doctype html><html><body style="margin:0;background:#111;color:#fff">
    <canvas id="c" width="1440" height="900" style="position:fixed;left:0;top:0;width:100vw;height:100vh"></canvas>
    <button id="a" style="position:fixed;left:0;top:0;width:50vw;height:20vh">A</button>
    <button id="b" style="position:fixed;left:0;top:20vh;width:50vw;height:20vh">B</button>
    <div id="status" style="position:fixed;left:0;top:45vh;font-size:20px">Menu</div>
    <script>
      const ctx = document.getElementById("c").getContext("2d");
      function board(parity) {
        const cw = 1440 / 9, ch = 900 / 8;
        for (let r = 0; r < 8; r++) for (let c = 0; c < 9; c++) {
          ctx.fillStyle = ((r + c + parity) % 2 === 0) ? "#fff" : "#000";
          ctx.fillRect(c * cw, r * ch, cw + 1, ch + 1);
        }
      }
      ${initialDraw}
      window.__GAME_QA_PROBE__ = { screen: "${initialScreen}" };
      document.getElementById("a").addEventListener("click", function () { ${aHandler} });
      document.getElementById("b").addEventListener("click", function () {
        if (window.__GAME_QA_PROBE__.screen === "mid") {
          window.__GAME_QA_PROBE__ = { screen: "done" };
          document.getElementById("status").textContent = "Done";
          board(1);
        }
      });
    </script>
  </body></html>`;
}

function writeSite(dir: string, mode: "normal" | "changed-start" | "stuck"): string {
  const site = path.join(dir, "site");
  fs.mkdirSync(site, { recursive: true });
  fs.writeFileSync(path.join(site, "index.html"), siteHtml(mode), "utf-8");
  return site;
}

function writeManifest(dir: string, site: string, extra: { routePath?: string } = {}): string {
  const manifestPath = path.join(dir, "manifest.yaml");
  const scenarios: Array<Record<string, unknown>> = [
    {
      id: "record-src",
      targetId: "site",
      mode: "replay",
      profile: "desktop",
      preset: "fast",
      observationMode: "fixture",
      terminalPostcondition: { type: "probe", path: "screen", op: "eq", value: "done" },
      steps: [
        { action: TAP_A, description: "press A" },
        { action: TAP_B, description: "press B" },
      ],
    },
  ];
  if (extra.routePath) {
    scenarios.push({
      id: "replay-exported",
      targetId: "site",
      mode: "replay",
      profile: "desktop",
      preset: "fast",
      observationMode: "fixture",
      terminalPostcondition: { type: "probe", path: "screen", op: "eq", value: "done" },
      route: extra.routePath,
    });
  }
  fs.writeFileSync(manifestPath, YAML.stringify({
    version: 1,
    projectId: "replay-divergence",
    name: "Replay Divergence",
    presets: [{ id: "fast", maxWallMs: 20000, maxActions: 10, maxModelCalls: 0, maxArtifactBytes: 10_000_000, maxIdleMs: 5000 }],
    targets: [{ id: "site", type: "static-dir", dir: site, entry: "index.html" }],
    scenarios,
  }), "utf-8");
  return manifestPath;
}

async function recordRoute(): Promise<{ routeJson: string; dataDir: string; runId: string }> {
  const dir = tempDir("gqa-replay-record-");
  dirs.push(dir);
  const site = writeSite(dir, "normal");
  const service = new PlaytestService({ dataDir: dir });
  const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
  try {
    service.registerProject(writeManifest(dir, site));
    const started = service.startRun({ projectId: "replay-divergence", scenarioId: "record-src" });
    const run = await waitForTerminal(service, started.run.runId, 45000);
    expect(run.verdict).toBe("passed");
    expect(run.goalVerification).toBe("verified_pass");
    const exported = service.exportRunAsRoute(run.runId);
    expect(RouteSchema.safeParse(exported.route).success).toBe(true);
    expect(exported.route.steps).toHaveLength(2);
    expect(exported.route.steps.every((s) => s.expectedVisualChange === true)).toBe(true);
    expect(exported.route.startState?.profileId).toBe("desktop");
    expect(exported.route.startState?.visualHash).toBeTruthy();
    expect(exported.route.sessionClocks?.map((clock) => clock.stepIndex)).toEqual([0]);
    expect(exported.route.steps[0]?.timing).toBeDefined();
    return { routeJson: JSON.stringify(exported.route), dataDir: dir, runId: run.runId };
  } finally {
    await worker.stop();
    service.close();
  }
}

describe("recorded route replay divergence guards", () => {
  it("replays an exported route with matching start state and reaches a verified goal", async () => {
    const recorded = await recordRoute();
    const dir = tempDir("gqa-replay-ok-");
    dirs.push(dir);
    const site = writeSite(dir, "normal");
    const routePath = path.join(dir, "route.json");
    fs.writeFileSync(routePath, recorded.routeJson, "utf-8");
    const service = new PlaytestService({ dataDir: dir });
    const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
    try {
      service.registerProject(writeManifest(dir, site, { routePath }));
      const started = service.startRun({ projectId: "replay-divergence", scenarioId: "replay-exported" });
      const run = await waitForTerminal(service, started.run.runId, 45000);
      expect(run.state).toBe("completed");
      expect(run.verdict).toBe("passed");
      expect(run.goalVerification).toBe("verified_pass");
      expect(run.stopReason).toBe("goal_completed");
      expect(run.actionsCount).toBe(2);
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90000);

  it("stops before actions and reports the start-state divergence when replay begins in a different state", async () => {
    const recorded = await recordRoute();
    const dir = tempDir("gqa-replay-start-");
    dirs.push(dir);
    const site = writeSite(dir, "changed-start");
    const routePath = path.join(dir, "route.json");
    fs.writeFileSync(routePath, recorded.routeJson, "utf-8");
    const service = new PlaytestService({ dataDir: dir });
    const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
    try {
      service.registerProject(writeManifest(dir, site, { routePath }));
      const started = service.startRun({ projectId: "replay-divergence", scenarioId: "replay-exported" });
      const run = await waitForTerminal(service, started.run.runId, 45000);
      expect(run.state).toBe("completed");
      expect(run.verdict).toBe("partial");
      expect(run.stopReason).toBe("replay_diverged");
      expect(run.goalVerification).toBe("not_verified");
      expect(run.actionsCount).toBe(0);
      const findings = service.listFindings(run.runId, { limit: 50 }).findings;
      expect(findings.some((f) => f.title.includes("Replay diverged from recorded route start"))).toBe(true);
      const report = fs.readFileSync(path.join(service.runDir(run.runId), "report.md"), "utf-8");
      expect(report).toContain("replay_diverged");
      expect(report).toContain("Replay diverged from recorded route start");
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90000);

  it("stops at the first action whose replayed state does not change, never continuing silently or passing", async () => {
    const recorded = await recordRoute();
    const dir = tempDir("gqa-replay-step-");
    dirs.push(dir);
    const site = writeSite(dir, "stuck");
    const routePath = path.join(dir, "route.json");
    fs.writeFileSync(routePath, recorded.routeJson, "utf-8");
    const service = new PlaytestService({ dataDir: dir });
    const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
    try {
      service.registerProject(writeManifest(dir, site, { routePath }));
      const started = service.startRun({ projectId: "replay-divergence", scenarioId: "replay-exported" });
      const run = await waitForTerminal(service, started.run.runId, 45000);
      expect(run.state).toBe("completed");
      expect(run.verdict).toBe("partial");
      expect(run.stopReason).toBe("replay_diverged");
      expect(run.goalVerification).toBe("not_verified");
      expect(run.actionsCount).toBe(1);
      const events = readTimelineEvents(path.join(service.runDir(run.runId), "timeline.jsonl.gz"));
      expect(events.filter((e) => e.type === "action.intent")).toHaveLength(1);
      const findings = service.listFindings(run.runId, { limit: 50 }).findings;
      expect(findings.some((f) => f.title === "Replay diverged from recorded route")).toBe(true);
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90000);

  it("resume keeps unique timeline action IDs and exports the full lineage route without collisions", async () => {
    const recorded = await recordRoute();
    // Re-open the recording data dir with a fresh service/worker and resume from its run.
    const service = new PlaytestService({ dataDir: recorded.dataDir });
    const worker = startWorker({ dataDir: recorded.dataDir, pollMs: 40, headless: true });
    try {
      const resumed = service.startRun({
        projectId: "replay-divergence",
        scenarioId: "record-src",
        resumeFromRunId: recorded.runId,
      });
      const run = await waitForTerminal(service, resumed.run.runId, 45000);
      expect(run.state).toBe("completed");
      const events = readTimelineEvents(path.join(service.runDir(run.runId), "timeline.jsonl.gz"));
      const intents = events.filter((e) => e.type === "action.intent");
      const ids = intents.map((e) => (e.type === "action.intent" ? e.actionId : ""));
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
      const exported = service.exportRunAsRoute(run.runId);
      expect(exported.route.steps).toHaveLength(4);
      expect(exported.skippedActionIds).toEqual([]);
      expect(exported.route.startState?.visualHash).toBeTruthy();
      expect(exported.route.sessionBoundaries).toEqual([2]);
      expect(exported.route.steps[1]?.expectedVisualChange).toBeUndefined();
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90000);

  it("does not treat a recorded wait whose animation phase repeats the same frame as a replay divergence", async () => {
    const dir = tempDir("gqa-replay-wait-");
    dirs.push(dir);
    const site = writeSite(dir, "normal");
    const routePath = path.join(dir, "wait-route.json");
    fs.writeFileSync(routePath, JSON.stringify({
      version: 1,
      startState: { profileId: "desktop", viewportCss: { width: 1440, height: 900 } },
      steps: [
        { action: { kind: "wait", durationMs: 100 }, description: "recorded wait", expectedVisualChange: true },
        { action: TAP_A, description: "press A", expectedVisualChange: true },
        { action: TAP_B, description: "press B", expectedVisualChange: true },
      ],
    }), "utf-8");
    const service = new PlaytestService({ dataDir: dir });
    const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
    try {
      service.registerProject(writeManifest(dir, site, { routePath }));
      const started = service.startRun({ projectId: "replay-divergence", scenarioId: "replay-exported" });
      const run = await waitForTerminal(service, started.run.runId, 45000);
      expect(run.state).toBe("completed");
      expect(run.verdict).toBe("passed");
      expect(run.goalVerification).toBe("verified_pass");
      expect(run.stopReason).toBe("goal_completed");
      expect(run.actionsCount).toBe(3);
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90000);

  it("reloads the page at a resumed run boundary while preserving storage progress", async () => {
    const dir = tempDir("gqa-replay-boundary-");
    dirs.push(dir);
    const site = path.join(dir, "site");
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, "index.html"), `<!doctype html><html><body style="margin:0;background:#111;color:#fff">
      <div id="status" style="position:fixed;left:0;top:45vh;font-size:20px">Menu</div>
      <div id="root"></div>
      <script>
        const stage = localStorage.getItem("stage") || "0";
        const root = document.getElementById("root");
        const status = document.getElementById("status");
        window.__GAME_QA_PROBE__ = { screen: stage === "0" ? "menu" : "mid" };
        if (stage === "0") {
          document.body.style.background = "#111";
          root.innerHTML = '<button id="a" style="position:fixed;left:0;top:0;width:50vw;height:20vh">A</button>';
          document.getElementById("a").addEventListener("click", function () {
            localStorage.setItem("stage", "1");
            document.body.style.background = "repeating-linear-gradient(90deg,#fff 0 10%,#000 10% 20%)";
            status.textContent = "Saved - reload required";
          });
        } else {
          document.body.style.background = "repeating-linear-gradient(90deg,#fff 0 10%,#000 10% 20%)";
          status.textContent = "Loaded";
          root.innerHTML = '<button id="b" style="position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2">B</button>';
          document.getElementById("b").addEventListener("click", function () {
            window.__GAME_QA_PROBE__ = { screen: "done" };
            document.body.style.background = "#fff";
            document.body.style.color = "#000";
            document.getElementById("b").style.background = "#000";
            status.textContent = "Done";
          });
        }
      </script>
    </body></html>`, "utf-8");
    const routePath = path.join(dir, "boundary-route.json");
    fs.writeFileSync(routePath, JSON.stringify({
      version: 1,
      startState: { profileId: "desktop", viewportCss: { width: 1440, height: 900 } },
      sessionBoundaries: [1],
      steps: [
        { action: TAP_A, description: "save progress", expectedVisualChange: true },
        { action: TAP_B, description: "continue after resumed page load", expectedVisualChange: true },
      ],
    }), "utf-8");
    const service = new PlaytestService({ dataDir: dir });
    const worker = startWorker({ dataDir: dir, pollMs: 40, headless: true });
    try {
      service.registerProject(writeManifest(dir, site, { routePath }));
      const started = service.startRun({ projectId: "replay-divergence", scenarioId: "replay-exported" });
      const run = await waitForTerminal(service, started.run.runId, 45000);
      expect(run.state).toBe("completed");
      expect(run.verdict).toBe("passed");
      expect(run.goalVerification).toBe("verified_pass");
      expect(run.stopReason).toBe("goal_completed");
      expect(run.actionsCount).toBe(2);
    } finally {
      await worker.stop();
      service.close();
    }
  }, 90000);
});
