import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RouteSchema } from "../../src/contracts/manifest.js";
import { TimelineRecorder } from "../../src/evidence/recorder.js";
import { PlaytestService } from "../../src/runner/service.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) removeDir(dirs.pop()!);
});

function createTestService(): { dir: string; service: PlaytestService } {
  const dir = tempDir("gqa-pr9-");
  dirs.push(dir);
  const service = new PlaytestService({ dataDir: dir });
  return { dir, service };
}

function insertTerminalBatch(
  service: PlaytestService,
  profiles: Array<{ profileId: string; state: "completed" | "failed"; verdict: "passed" | "failed" }>,
  payloadHash: string,
): { batchId: string; runIds: string[] } {
  const { runs } = service.store.createBatchAndRuns({
    projectId: "proj1",
    targetId: "tgt1",
    scenarioId: "scn1",
    presetId: "default",
    mode: "smoke",
    payloadHash,
    runs: profiles.map((p) => ({ profileId: p.profileId })),
  });
  const batchId = runs[0]!.batchId;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    const spec = profiles[i]!;
    service.store.updateRun(run.runId, { state: "preparing" });
    service.store.updateRun(run.runId, { state: "running" });
    service.store.updateRun(run.runId, { state: "collecting" });
    service.store.updateRun(run.runId, {
      state: spec.state,
      verdict: spec.verdict,
      stopReason: spec.state === "completed" ? "goal_completed" : "harness_error",
      finishedAt: new Date().toISOString(),
    });
  }
  return { batchId, runIds: runs.map((r) => r.runId) };
}

describe("PR #9 batch summary and route export regressions", () => {
  it("computes batch summary across all runs even after 49 and 50 newer runs", () => {
    const { service } = createTestService();
    try {
      const { batchId: oldBatch } = insertTerminalBatch(
        service,
        [
          { profileId: "desktop", state: "completed", verdict: "passed" },
          { profileId: "mobile", state: "failed", verdict: "failed" },
        ],
        "hash_old",
      );

      for (let i = 0; i < 49; i++) {
        insertTerminalBatch(
          service,
          [{ profileId: "desktop", state: "completed", verdict: "passed" }],
          `hash_new_${i}`,
        );
      }
      const after49 = service.getBatchSummary(oldBatch);
      expect(after49.total).toBe(2);
      expect(after49.passed).toBe(1);
      expect(after49.failed).toBe(1);
      expect(after49.verdict).toBe("failed");

      insertTerminalBatch(
        service,
        [{ profileId: "desktop", state: "completed", verdict: "passed" }],
        "hash_new_49",
      );
      const after50 = service.getBatchSummary(oldBatch);
      expect(after50.total).toBe(2);
      expect(after50.passed).toBe(1);
      expect(after50.failed).toBe(1);
      expect(after50.verdict).toBe("failed");
    } finally {
      service.close();
    }
  });

  it("exports only successful matched action.intent/action.result events conforming to RouteSchema", async () => {
    const { dir, service } = createTestService();
    try {
      const { runIds } = insertTerminalBatch(
        service,
        [{ profileId: "desktop", state: "completed", verdict: "passed" }],
        "hash_route",
      );
      const runId = runIds[0]!;
      const runDir = service.runDir(runId);
      fs.mkdirSync(runDir, { recursive: true });
      const rec = new TimelineRecorder(runId, runDir, { maxBytes: 1024 * 1024 });
      rec.append({
        type: "action.intent",
        actionId: "act_ok",
        input: { kind: "tap", at: { x: 0.5, y: 0.5 } },
        policySource: "explore",
        description: "Click Start",
      });
      rec.append({
        type: "action.result",
        actionId: "act_ok",
        dispatched: true,
        observationBefore: "obs_1",
        observationAfter: "obs_2",
        postcondition: { ok: true, detail: "screen changed" },
        error: null,
      });
      rec.append({
        type: "action.intent",
        actionId: "act_fail",
        input: { kind: "press", key: "Space" },
        policySource: "explore",
      });
      rec.append({
        type: "action.result",
        actionId: "act_fail",
        dispatched: false,
        observationBefore: "obs_2",
        observationAfter: null,
        error: "element detached",
      });
      await rec.finalize();

      const exported = service.exportRunAsRoute(runId);
      const parsed = RouteSchema.safeParse(exported.route);
      expect(parsed.success).toBe(true);
      expect(exported.route.version).toBe(1);
      expect(exported.route.steps).toHaveLength(1);
      expect(exported.route.steps[0]).toEqual({
        action: { kind: "tap", at: { x: 0.5, y: 0.5 } },
        description: "Click Start",
      });
      expect(exported.skippedActionIds).toEqual(["act_fail"]);
      expect(exported.sourceRunId).toBe(runId);
    } finally {
      service.close();
    }
  });
});
