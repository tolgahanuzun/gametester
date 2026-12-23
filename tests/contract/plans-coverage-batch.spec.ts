import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import { startWorker } from "../../src/runner/worker.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

function fixtureProject(dir: string) {
  const siteDir = path.join(dir, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(
    path.join(siteDir, "index.html"),
    `<!doctype html><html><body><button id="start" onclick="this.textContent='Started'">Start</button></body></html>`,
    "utf-8",
  );
  const manifestPath = path.join(dir, "qa.yaml");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      version: 1,
      projectId: "demo-plan",
      name: "Demo Plan Project",
      targets: [{ id: "web", type: "static-dir", dir: siteDir }],
      profiles: [
        { id: "mobile-390", viewport: { width: 390, height: 844 }, hasTouch: true },
      ],
      presets: [{ id: "fast", maxWallMs: 30000, maxActions: 5, maxModelCalls: 0 }],
      scenarios: [
        {
          id: "smoke-a",
          targetId: "web",
          mode: "replay",
          profile: "desktop",
          preset: "fast",
          steps: [{ action: { kind: "tap", at: { x: 0.05, y: 0.05 } }, description: "Tap start" }],
        },
      ],
    }),
    "utf-8",
  );
  return { manifestPath, siteDir };
}

describe("Issue #4 & #6 plans, batch rerun/export, coverage, and parallel worker", () => {
  it("creates versioned test plans, reruns only failed runs, and exports unified batch markdown", () => {
    const dir = tempDir("gqa-plans-");
    dirs.push(dir);
    const { manifestPath } = fixtureProject(dir);
    const service = new PlaytestService({ dataDir: dir });
    try {
      service.registerProject(manifestPath);
      const v1 = service.saveTestPlan({
        projectId: "demo-plan",
        name: "Release Matrix",
        workflow: "regression",
        config: { scenarioId: "smoke-a", profileIds: ["desktop", "mobile-390"], presetId: "fast" },
      });
      expect(v1.version).toBe(1);

      const v2 = service.saveTestPlan({
        planId: v1.planId,
        projectId: "demo-plan",
        name: "Release Matrix v2",
        workflow: "regression",
        config: { scenarioId: "smoke-a", profileIds: ["desktop", "mobile-390"], presetId: "fast" },
      });
      expect(v2.version).toBe(2);
      expect(service.listTestPlans("demo-plan")).toHaveLength(1);

      const started = service.runTestPlan(v2.planId);
      expect(started.planVersion).toBe(2);
      expect(started.runs).toHaveLength(2);

      // Mark desktop passed and mobile failed.
      const desktop = started.runs.find((r) => r.profileId === "desktop")!;
      const mobile = started.runs.find((r) => r.profileId === "mobile-390")!;
      for (const r of [desktop, mobile]) {
        service.store.updateRun(r.runId, { state: "preparing" });
        service.store.updateRun(r.runId, { state: "running" });
        service.store.updateRun(r.runId, { state: "collecting" });
      }
      service.store.updateRun(desktop.runId, {
        state: "completed",
        verdict: "passed",
        stopReason: "goal_completed",
        finishedAt: new Date().toISOString(),
      });
      service.store.updateRun(mobile.runId, {
        state: "failed",
        verdict: "failed",
        stopReason: "harness_error",
        finishedAt: new Date().toISOString(),
      });

      const rerun = service.rerunFailedInBatch(started.batchId);
      expect(rerun.rerunCount).toBe(1);
      expect(rerun.skippedPassedCount).toBe(1);
      expect(rerun.runs[0]!.profileId).toBe("mobile-390");

      const report = service.exportBatchMarkdown(started.batchId);
      expect(report.verdict).toBe("failed");
      expect(report.markdown).toContain("# Batch Report:");
      expect(report.markdown).toContain("desktop");
      expect(report.markdown).toContain("mobile-390");
    } finally {
      service.close();
    }
  });

  it("selects affected regression scenarios and falls back to full when baseline or scope is missing", () => {
    const dir = tempDir("gqa-cov-");
    dirs.push(dir);
    const service = new PlaytestService({ dataDir: dir });
    try {
      const scenarios = [
        { id: "lvl-1", tags: ["menu"] },
        { id: "lvl-2", tags: ["physics"] },
        { id: "lvl-3", tags: ["audio"] },
      ];
      // No baseline -> full
      expect(
        service.selectRegressionSuite({ projectId: "p1", buildDigest: "b2", scenarios }).mode,
      ).toBe("full");

      service.store.upsertCoverageRecord({
        projectId: "p1",
        buildDigest: "b1",
        scenarioId: "lvl-1",
        deviceProfile: "desktop",
        status: "passed",
      });
      service.store.upsertCoverageRecord({
        projectId: "p1",
        buildDigest: "b1",
        scenarioId: "lvl-2",
        deviceProfile: "desktop",
        status: "failed",
      });
      service.store.upsertCoverageRecord({
        projectId: "p1",
        buildDigest: "b1",
        scenarioId: "lvl-3",
        deviceProfile: "desktop",
        status: "passed",
      });

      // Changed tag "menu" + prior failure "lvl-2" -> affected
      const affected = service.selectRegressionSuite({
        projectId: "p1",
        buildDigest: "b2",
        baselineDigest: "b1",
        scenarios,
        changedTags: ["menu"],
      });
      expect(affected.mode).toBe("affected");
      expect(affected.selectedScenarioIds).toEqual(["lvl-1", "lvl-2"]);
      expect(affected.skippedScenarioIds).toEqual(["lvl-3"]);

      // Shared engine change -> full fallback
      const full = service.selectRegressionSuite({
        projectId: "p1",
        buildDigest: "b2",
        baselineDigest: "b1",
        scenarios,
        changedTags: ["menu"],
        sharedEngineChanged: true,
      });
      expect(full.mode).toBe("full");
      expect(full.selectedScenarioIds).toEqual(["lvl-1", "lvl-2", "lvl-3"]);
    } finally {
      service.close();
    }
  });

  it("runs desktop and mobile profiles with concurrency=1 and concurrency=2 and records coverage automatically", async () => {
    const runWithConcurrency = async (concurrency: number): Promise<number> => {
      const dir = tempDir(`gqa-par-${concurrency}-`);
      dirs.push(dir);
      const { manifestPath } = fixtureProject(dir);
      const service = new PlaytestService({ dataDir: dir });
      const worker = startWorker({ dataDir: dir, concurrency, pollMs: 50, headless: true });
      try {
        service.registerProject(manifestPath);
        const start = Date.now();
        const batch = service.startRunBatch({
          projectId: "demo-plan",
          scenarioId: "smoke-a",
          profileIds: ["desktop", "mobile-390"],
          presetId: "fast",
        });
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          const sum = service.getBatchSummary(batch.batchId);
          if (sum.running === 0 && sum.queued === 0) {
            expect(sum.total).toBe(2);
            const cov = service.store.listCoverageRecords("demo-plan");
            expect(cov.length).toBeGreaterThanOrEqual(2);
            return Date.now() - start;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`Batch timed out with concurrency=${concurrency}`);
      } finally {
        await worker.stop();
        service.close();
      }
    };

    const serialMs = await runWithConcurrency(1);
    const parallelMs = await runWithConcurrency(2);
    console.log(`[benchmark] serial(1 worker)=${serialMs}ms parallel(2 workers)=${parallelMs}ms`);
    expect(serialMs).toBeGreaterThan(0);
    expect(parallelMs).toBeGreaterThan(0);
  }, 120_000);
});
