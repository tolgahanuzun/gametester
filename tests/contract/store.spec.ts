import { afterEach, describe, expect, it } from "vitest";
import { ConflictError } from "../../src/contracts/errors.js";
import type { Finding } from "../../src/contracts/finding.js";
import { LeaseLostError, RunStore } from "../../src/runner/store.js";
import { validateFindings } from "../../src/report/validator.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

function makeStore(): RunStore {
  const dir = tempDir("gqa-store-");
  dirs.push(dir);
  return new RunStore(`${dir}/qa.sqlite`);
}

function batchInput(key: string | null, payloadHash = "hash-a") {
  return {
    projectId: "fixtures",
    targetId: "dom-menu",
    scenarioId: "dom-menu-smoke",
    presetId: "default",
    profileId: "desktop",
    mode: "smoke" as const,
    idempotencyKey: key,
    payloadHash,
  };
}

describe("SQLite RunStore", () => {
  it("deduplicates identical idempotency payloads and conflicts on different payloads", () => {
    const store = makeStore();
    const first = store.createBatchAndRun(batchInput("key-1"));
    expect(first.created).toBe(true);
    const second = store.createBatchAndRun(batchInput("key-1"));
    expect(second.created).toBe(false);
    expect(second.run.runId).toBe(first.run.runId);
    expect(() => store.createBatchAndRun(batchInput("key-1", "hash-b"))).toThrow(ConflictError);
    const other = store.createBatchAndRun(batchInput(null));
    expect(other.created).toBe(true);
    expect(other.run.runId).not.toBe(first.run.runId);
    store.close();
  });

  it("keeps the original snapshot when an idempotency key returns an existing run", () => {
    const store = makeStore();
    const first = store.createBatchAndRun({ ...batchInput("snapshot-key"), snapshotJson: "{\"version\":1}" });
    expect(first.created).toBe(true);
    expect(store.getRunSnapshotJson(first.run.runId)).toBe("{\"version\":1}");

    const duplicate = store.createBatchAndRun({ ...batchInput("snapshot-key"), snapshotJson: "{\"version\":2}" });
    expect(duplicate.created).toBe(false);
    expect(duplicate.run.runId).toBe(first.run.runId);
    expect(store.getRunSnapshotJson(first.run.runId)).toBe("{\"version\":1}");
    store.close();
  });

  it("prevents two active runs on the same profile and fences leases by generation", () => {
    const store = makeStore();
    const r1 = store.createBatchAndRun(batchInput(null)).run;
    const r2 = store.createBatchAndRun(batchInput(null)).run;
    expect(r1.profileId).toBe("desktop");
    const claimed1 = store.claimNextRun("worker-a", 5000, 1000);
    expect(claimed1?.runId).toBe(r1.runId);
    expect(claimed1?.leaseGeneration).toBe(1);
    // same profile is locked while r1 holds an active lease
    expect(store.claimNextRun("worker-b", 5000, 1000)).toBeNull();

    // renew with correct generation succeeds; stale generation fails
    expect(store.renewLease(r1.runId, "worker-a", 1, 5000, 2000)).toBe(true);
    expect(store.renewLease(r1.runId, "worker-b", 1, 5000, 2000)).toBe(false);
    expect(store.renewLease(r1.runId, "worker-a", 0, 5000, 2000)).toBe(false);

    // finish r1; r2 can now be claimed
    store.updateRun(r1.runId, {
      state: "running",
      leaseOwner: "worker-a",
      leaseGeneration: 1,
    });
    store.updateRun(r1.runId, {
      state: "collecting",
    });
    store.updateRun(r1.runId, {
      state: "completed",
      verdict: "passed",
      stopReason: "goal_completed",
      finishedAt: new Date(3000).toISOString(),
    });
    const claimed2 = store.claimNextRun("worker-b", 5000, 3000);
    expect(claimed2?.runId).toBe(r2.runId);
    expect(claimed2?.leaseGeneration).toBe(1);
    store.close();
  });

  it("recovers expired leases as interrupted with partial verdict", () => {
    const store = makeStore();
    const run = store.createBatchAndRun(batchInput(null)).run;
    store.claimNextRun("worker-a", 1000, 1000);
    store.updateRun(run.runId, { state: "running" });
    store.updateRun(run.runId, { actionsCount: 2 });
    // before expiry: nothing recovered
    expect(store.recoverExpiredLeases(1500)).toHaveLength(0);
    // after expiry: interrupted/partial/worker_lost
    const recovered = store.recoverExpiredLeases(3000);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.state).toBe("interrupted");
    expect(recovered[0]!.verdict).toBe("partial");
    expect(recovered[0]!.stopReason).toBe("worker_lost");
    expect(recovered[0]!.leaseOwner).toBeNull();
    store.close();
  });

  it("cancels queued runs immediately and flags running runs for abort", () => {
    const store = makeStore();
    const queued = store.createBatchAndRun(batchInput(null)).run;
    const cancelQueued = store.requestCancel(queued.runId);
    expect(cancelQueued.alreadyTerminal).toBe(false);
    expect(cancelQueued.run.state).toBe("cancelled");
    expect(cancelQueued.run.verdict).toBe("partial");
    expect(cancelQueued.run.stopReason).toBe("user_cancel");
    const second = store.requestCancel(queued.runId);
    expect(second.alreadyTerminal).toBe(true);

    const running = store.createBatchAndRun(batchInput(null)).run;
    store.claimNextRun("worker-a", 5000, 1000);
    store.updateRun(running.runId, { state: "running" });
    const flagged = store.requestCancel(running.runId);
    expect(flagged.alreadyTerminal).toBe(false);
    expect(flagged.run.state).toBe("running");
    expect(store.isCancelRequested(running.runId)).toBe(true);
    store.close();
  });

  it("paginates findings with a stable cursor (max 50)", () => {
    const store = makeStore();
    const run = store.createBatchAndRun(batchInput(null)).run;
    for (let i = 0; i < 55; i++) {
      const f: Finding = {
        findingId: `fnd_${String(i).padStart(4, "0")}`,
        runId: run.runId,
        class: "confirmed",
        severity: "P2",
        confidence: "high",
        category: "technical",
        title: `Finding ${i}`,
        description: "d",
        evidenceIds: ["obs_000001"],
        createdAt: new Date(1000 + i).toISOString(),
      };
      store.addFinding(f);
    }
    const page1 = store.listFindings(run.runId, { limit: 50 });
    expect(page1.findings).toHaveLength(50);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = store.listFindings(run.runId, { limit: 50, cursor: page1.nextCursor });
    expect(page2.findings).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
    expect(page1.findings[0]!.findingId).toBe("fnd_0000");
    expect(page2.findings[4]!.findingId).toBe("fnd_0054");
    store.close();
  });

  it("reconciles an interim finding with final validation in SQLite and exposes the same result", () => {
    const store = makeStore();
    const run = store.createBatchAndRun(batchInput(null)).run;
    const interim: Finding = {
      findingId: "fnd_interim",
      runId: run.runId,
      class: "confirmed",
      severity: "P1",
      confidence: "high",
      category: "technical",
      title: "Interim issue",
      description: "Needs final evidence validation",
      evidenceIds: ["obs_missing"],
      createdAt: new Date(1000).toISOString(),
    };
    store.addFinding(interim);
    expect(store.listFindings(run.runId).findings).toEqual([interim]);

    const validation = validateFindings([interim, { ...interim, findingId: "fnd_other_run", runId: "run_other" }], {
      runId: run.runId,
      observationIds: new Set(),
      artifactIds: new Set(),
      timelineSeqs: new Set(),
    });
    expect(validation).toMatchObject({ downgraded: 1, rejected: 1 });
    expect(validation.findings).toHaveLength(1);
    store.upsertFinding(validation.findings[0]!);

    const apiFindings = store.listFindings(run.runId).findings;
    expect(apiFindings).toEqual(validation.findings);
    expect(apiFindings[0]).toMatchObject({ class: "hypothesis", confidence: "low", category: "hypothesis" });
    expect(JSON.parse(JSON.stringify(apiFindings))).toEqual(JSON.parse(JSON.stringify(validation.findings)));
    store.close();
  });

  it("fences worker mutations (checkpoint, artifact, finding, terminal) by owner+generation", () => {
    const store = makeStore();
    const run = store.createBatchAndRun(batchInput(null)).run;
    const claimed = store.claimNextRun("worker-a", 5000, 1000)!;
    expect(claimed.leaseOwner).toBe("worker-a");
    expect(claimed.leaseGeneration).toBe(1);
    const fence = { owner: "worker-a", generation: 1 };

    // Correct fence succeeds.
    expect(
      store.updateRun(run.runId, { state: "running", actionsCount: 1 }, fence).actionsCount,
    ).toBe(1);

    // Stale generation or wrong owner is rejected in the same transaction.
    expect(() => store.updateRun(run.runId, { actionsCount: 99 }, { owner: "worker-a", generation: 0 })).toThrow(
      LeaseLostError,
    );
    expect(() => store.updateRun(run.runId, { actionsCount: 99 }, { owner: "worker-b", generation: 1 })).toThrow(
      LeaseLostError,
    );
    expect(() =>
      store.addArtifact(
        {
          runId: run.runId,
          kind: "thumbnail",
          relPath: "artifacts/x.jpg",
          mime: "image/jpeg",
          bytes: 1,
          sha256: "a".repeat(64),
        },
        { owner: "worker-a", generation: 0 },
      ),
    ).toThrow(LeaseLostError);
    expect(() =>
      store.addFinding(
        {
          findingId: "fnd_fence1",
          runId: run.runId,
          class: "confirmed",
          severity: "P2",
          confidence: "high",
          category: "technical",
          title: "t",
          description: "d",
          evidenceIds: ["obs_000001"],
          createdAt: new Date(1000).toISOString(),
        },
        { owner: "worker-b", generation: 1 },
      ),
    ).toThrow(LeaseLostError);
    // Rejected writes did not mutate state.
    expect(store.getRun(run.runId)!.actionsCount).toBe(1);
    expect(store.listArtifacts(run.runId)).toHaveLength(0);
    expect(store.countFindings(run.runId)).toBe(0);

    // Fenced artifact + finding succeed while the lease is valid.
    store.addArtifact(
      {
        runId: run.runId,
        kind: "thumbnail",
        relPath: "artifacts/x.jpg",
        mime: "image/jpeg",
        bytes: 1,
        sha256: "a".repeat(64),
      },
      fence,
    );
    expect(store.listArtifacts(run.runId)).toHaveLength(1);

    // Lease recovery clears the owner and bumps generation: old fence rejected.
    const recovered = store.recoverExpiredLeases(10000);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.leaseGeneration).toBe(2);
    expect(() =>
      store.updateRun(run.runId, { state: "failed", verdict: "inconclusive", stopReason: "harness_error" }, fence),
    ).toThrow(LeaseLostError);
    store.close();
  });

  it("keeps idempotency conflict behavior across separate store connections", () => {
    const dir = tempDir("gqa-store-");
    dirs.push(dir);
    const dbPath = `${dir}/qa.sqlite`;
    const storeA = new RunStore(dbPath);
    const storeB = new RunStore(dbPath);
    try {
      const first = storeA.createBatchAndRun(batchInput("shared-key"));
      expect(first.created).toBe(true);
      const same = storeB.createBatchAndRun(batchInput("shared-key"));
      expect(same.created).toBe(false);
      expect(same.run.runId).toBe(first.run.runId);
      expect(() => storeB.createBatchAndRun(batchInput("shared-key", "different-hash"))).toThrow(ConflictError);
      // A conflicted create must not insert a new batch or run.
      expect(storeA.listRuns({ limit: 10 })).toHaveLength(1);
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it("stores artifacts per run and updates zip artifacts on re-export", () => {
    const store = makeStore();
    const run = store.createBatchAndRun(batchInput(null)).run;
    const a1 = store.addArtifact({
      runId: run.runId,
      kind: "thumbnail",
      relPath: "artifacts/obs_000001_thumb.jpg",
      mime: "image/jpeg",
      bytes: 100,
      sha256: "a".repeat(64),
    });
    expect(store.getArtifact(run.runId, a1.artifactId)?.bytes).toBe(100);
    expect(store.getArtifact("run_other000", a1.artifactId)).toBeNull();
    const zip1 = store.upsertArtifactByRelPath({
      runId: run.runId,
      kind: "zip",
      relPath: "qa-result.zip",
      mime: "application/zip",
      bytes: 500,
      sha256: "b".repeat(64),
    });
    const zip2 = store.upsertArtifactByRelPath({
      runId: run.runId,
      kind: "zip",
      relPath: "qa-result.zip",
      mime: "application/zip",
      bytes: 700,
      sha256: "c".repeat(64),
    });
    expect(zip2.artifactId).toBe(zip1.artifactId);
    expect(zip2.bytes).toBe(700);
    expect(store.getRun(run.runId)!.artifactBytes).toBe(100 + 700);
    store.close();
  });
});
