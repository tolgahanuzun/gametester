import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import { startWorker } from "../../src/runner/worker.js";
import { removeDir, tempDir, waitForTerminal } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeDir(dir); });

it("preserves calendar rollover and restores the recorded time at a session reload", async () => {
  const dir = tempDir("gqa-replay-calendar-");
  dirs.push(dir);
  const site = path.join(dir, "site");
  fs.mkdirSync(site);
  fs.writeFileSync(path.join(site, "index.html"), `<!doctype html><html><body>
    <button style="position:fixed;inset:0;width:100%;height:100%">Record day</button>
    <script>document.querySelector('button').onclick = () => {
      const days = JSON.parse(localStorage.getItem('days') || '[]');
      days.push(new Date().getDate()); localStorage.setItem('days', JSON.stringify(days));
    };</script></body></html>`);
  const route = {
    version: 1,
    sessionBoundaries: [2],
    sessionClocks: [
      { stepIndex: 0, timeMs: new Date(2026, 11, 23, 23, 59).getTime() },
      { stepIndex: 2, timeMs: new Date(2026, 11, 25, 0, 5).getTime() },
    ],
    steps: [
      { action: { kind: "wait", durationMs: 100 }, timing: { startMs: 120000, endMs: 120200 } },
      { action: { kind: "tap", at: { x: 0.5, y: 0.5 } }, timing: { startMs: 120300, endMs: 121000 } },
      { action: { kind: "tap", at: { x: 0.5, y: 0.5 } }, timing: { startMs: 0, endMs: 700 } },
    ],
  };
  const routePath = path.join(dir, "route.json");
  fs.writeFileSync(routePath, JSON.stringify(route));
  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({
    version: 1, projectId: "calendar", name: "Calendar",
    presets: [{ id: "test", maxWallMs: 60000, maxActions: 5, maxModelCalls: 0, maxArtifactBytes: 10000000, maxIdleMs: 30000 }],
    targets: [{ id: "site", type: "static-dir", dir: site, entry: "index.html" }],
    scenarios: [{ id: "replay", targetId: "site", mode: "replay", profile: "desktop", preset: "test", route: routePath }],
  }));
  const service = new PlaytestService({ dataDir: dir });
  const worker = startWorker({ dataDir: dir, pollMs: 40 });
  try {
    service.registerProject(manifest);
    const run = service.startRun({ projectId: "calendar", scenarioId: "replay" }).run;
    const result = await waitForTerminal(service, run.runId, 45000);
    expect(result.stopReason, result.errorMessage ?? undefined).toBe("goal_completed");
    expect(result.actionsCount).toBe(3);
    expect(result.modelCallsCount).toBe(0);
    const storage = JSON.parse(fs.readFileSync(path.join(service.runDir(run.runId), "storage-state.json"), "utf8"));
    const days = storage.origins[0].localStorage.find((entry: { name: string }) => entry.name === "days");
    expect(JSON.parse(days.value)).toEqual([24, 25]);
  } finally {
    await worker.stop();
    service.close();
  }
}, 60000);
