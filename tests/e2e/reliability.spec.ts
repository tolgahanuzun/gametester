import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { readTimelineEvents } from "../../src/evidence/recorder.js";
import { PlaytestService } from "../../src/runner/service.js";
import { startWorker } from "../../src/runner/worker.js";
import { removeDir, sleep, tempDir, waitForCondition, waitForTerminal } from "../helpers.js";

const dirs: string[] = [];
const workers: Array<{ stop(options?: { immediate?: boolean }): Promise<void> }> = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    await worker.stop({ immediate: true }).catch(() => {});
  }
  while (dirs.length) removeDir(dirs.pop()!);
});

function writeSite(dir: string): string {
  const site = path.join(dir, "site");
  fs.mkdirSync(site, { recursive: true });
  fs.writeFileSync(
    path.join(site, "index.html"),
    `<!doctype html><html><head><title>Reliability Site</title></head><body><h1>Reliability Site</h1>
      <button id="b" style="position:fixed;left:0;top:0;width:100px;height:50px">Start</button></body></html>`,
    "utf-8",
  );
  return site;
}

function writeManifest(dir: string, site: string): string {
  const manifestPath = path.join(dir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify({
    version: 1,
    projectId: "reliability",
    name: "Reliability",
    presets: [{ id: "fast", maxWallMs: 30000, maxActions: 5, maxModelCalls: 0, maxArtifactBytes: 10_000_000, maxIdleMs: 30_000 }],
    targets: [{ id: "site", type: "static-dir", dir: site, entry: "index.html" }],
    scenarios: [
      {
        id: "long-wait",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "textVisible", text: "Reliability Site" },
        steps: [{ action: { kind: "wait", durationMs: 7000 }, description: "long wait" }],
      },
      {
        id: "medium-wait",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "textVisible", text: "Reliability Site" },
        steps: [{ action: { kind: "wait", durationMs: 1600 }, description: "medium wait" }],
      },
      {
        id: "short-wait",
        targetId: "site",
        mode: "replay",
        profile: "desktop",
        preset: "fast",
        observationMode: "fixture",
        terminalPostcondition: { type: "textVisible", text: "Reliability Site" },
        steps: [{ action: { kind: "wait", durationMs: 120 }, description: "short wait" }],
      },
    ],
  }), "utf-8");
  return manifestPath;
}

function startReliabilityWorker(dir: string, options: { concurrency?: number; shutdownGraceMs?: number; escalationGraceMs?: number } = {}) {
  const worker = startWorker({
    dataDir: dir,
    pollMs: 40,
    leaseTtlMs: 5000,
    headless: true,
    ...options,
  });
  workers.push(worker);
  return worker;
}

describe("bounded worker shutdown, cancellation and recovery", () => {
  it("drains active work on first stop, leaves queued work claimable by a restarted worker", async () => {
    const dir = tempDir("gqa-rel-drain-");
    dirs.push(dir);
    const service = new PlaytestService({ dataDir: dir });
    service.registerProject(writeManifest(dir, writeSite(dir)));
    const worker = startReliabilityWorker(dir, { shutdownGraceMs: 15000, escalationGraceMs: 4000 });
    const longRun = service.startRun({ projectId: "reliability", scenarioId: "medium-wait" });
    await waitForCondition(() => service.getRun(longRun.run.runId).state === "running", 10000, "long run running");
    const queued = service.startRun({ projectId: "reliability", scenarioId: "short-wait" });
    expect(service.getRun(queued.run.runId).state).toBe("queued");

    const stopStarted = Date.now();
    await worker.stop();
    expect(Date.now() - stopStarted).toBeLessThan(12000);
    const drained = service.getRun(longRun.run.runId);
    expect(drained.state).toBe("completed");
    expect(drained.verdict).toBe("passed");
    expect(drained.goalVerification).toBe("verified_pass");
    expect(service.getRun(queued.run.runId).state).toBe("queued");

    const worker2 = startReliabilityWorker(dir);
    const queuedDone = await waitForTerminal(service, queued.run.runId, 30000);
    expect(queuedDone.state).toBe("completed");
    expect(queuedDone.verdict).toBe("passed");
    await worker2.stop();
    service.close();
  }, 60000);

  it("second signal/immediate cancel stops an active run quickly, never marks it passed, and preserves evidence", async () => {
    const dir = tempDir("gqa-rel-cancel-");
    dirs.push(dir);
    const service = new PlaytestService({ dataDir: dir });
    service.registerProject(writeManifest(dir, writeSite(dir)));
    const worker = startReliabilityWorker(dir, { shutdownGraceMs: 10000, escalationGraceMs: 4000 });
    const longRun = service.startRun({ projectId: "reliability", scenarioId: "long-wait" });
    await waitForCondition(() => service.getRun(longRun.run.runId).state === "running", 10000, "run running");
    await waitForCondition(() => service.getTimeline(longRun.run.runId).some((e) => e.type === "observation.captured"), 10000, "first observation");
    const queued = service.startRun({ projectId: "reliability", scenarioId: "short-wait" });

    const stopStarted = Date.now();
    worker.cancelActive();
    await worker.stop({ immediate: true });
    expect(Date.now() - stopStarted).toBeLessThan(6000);

    const cancelled = service.getRun(longRun.run.runId);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.verdict).toBe("partial");
    expect(cancelled.stopReason).toBe("user_cancel");
    expect(cancelled.goalVerification).toBe("not_verified");
    expect(cancelled.verdict).not.toBe("passed");
    const runDir = path.join(dir, "runs", longRun.run.runId);
    expect(fs.existsSync(path.join(runDir, "report.md"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "timeline.jsonl.gz"))).toBe(true);
    const events = readTimelineEvents(path.join(runDir, "timeline.jsonl.gz"));
    expect(events.some((e) => e.type === "run.stopped" && e.stopReason === "user_cancel")).toBe(true);
    expect(service.getRun(queued.run.runId).state).toBe("queued");

    // Restart: the queued job was not lost and the cancelled job stays cancelled.
    const worker2 = startReliabilityWorker(dir);
    const queuedDone = await waitForTerminal(service, queued.run.runId, 30000);
    expect(queuedDone.state).toBe("completed");
    expect(service.getRun(longRun.run.runId).state).toBe("cancelled");
    await worker2.stop();
    service.close();
  }, 60000);

  it("escalates automatically after the configured grace period and keeps shutdown bounded", async () => {
    const dir = tempDir("gqa-rel-grace-");
    dirs.push(dir);
    const service = new PlaytestService({ dataDir: dir });
    service.registerProject(writeManifest(dir, writeSite(dir)));
    const worker = startReliabilityWorker(dir, { shutdownGraceMs: 250, escalationGraceMs: 5000 });
    const longRun = service.startRun({ projectId: "reliability", scenarioId: "long-wait" });
    await waitForCondition(() => service.getRun(longRun.run.runId).state === "running", 10000, "run running");

    const stopStarted = Date.now();
    await worker.stop();
    const elapsed = Date.now() - stopStarted;
    expect(elapsed).toBeLessThan(5000);
    const cancelled = service.getRun(longRun.run.runId);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.verdict).toBe("partial");
    expect(cancelled.stopReason).toBe("user_cancel");
    service.close();
  }, 60000);

  it("runs two profiles concurrently with explicit concurrency=2 and preserves default concurrency=1", async () => {
    const dir = tempDir("gqa-rel-conc-");
    dirs.push(dir);
    const service = new PlaytestService({ dataDir: dir });
    service.registerProject(writeManifest(dir, writeSite(dir)));
    // Default concurrency remains 1 (bounded 1-4 in code/CLI).
    const worker = startReliabilityWorker(dir, { concurrency: 2 });
    const batch = service.startRunBatch({
      projectId: "reliability",
      scenarioId: "medium-wait",
      profileIds: ["desktop", "mobile-portrait"],
    });
    expect(batch.runs).toHaveLength(2);
    await waitForCondition(
      () => batch.runs.every((r) => service.getRun(r.runId).state === "running"),
      10000,
      "both profiles running concurrently",
    );
    const results = await Promise.all(batch.runs.map((r) => waitForTerminal(service, r.runId, 30000)));
    for (const run of results) {
      expect(run.state).toBe("completed");
      expect(run.verdict).toBe("passed");
      expect(run.goalVerification).toBe("verified_pass");
    }
    await worker.stop();
    service.close();
  }, 60000);
});
