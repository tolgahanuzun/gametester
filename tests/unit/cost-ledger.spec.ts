import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunStore } from "../../src/runner/store.js";

const stores: RunStore[] = [];
const dirs: string[] = [];
const fence = { owner: "worker", generation: 1 };

function open(file: string): RunStore {
  const store = new RunStore(file);
  stores.push(store);
  return store;
}

function database(): RunStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gqa-cost-ledger-"));
  dirs.push(dir);
  return open(path.join(dir, "runs.sqlite"));
}

function create(store: RunStore, parent?: string): string {
  const { run } = store.createBatchAndRun({
    projectId: "project", targetId: "target", scenarioId: "scenario", presetId: "preset",
    profileId: "desktop", mode: "explore", payloadHash: "hash",
    snapshotJson: JSON.stringify({ preset: { maxCostUsd: 0.01 }, ...(parent ? { resumeFromRunId: parent } : {}) }),
  });
  store.db.prepare("UPDATE runs SET state='running', lease_owner=?, lease_generation=? WHERE run_id=?")
    .run(fence.owner, fence.generation, run.runId);
  return run.runId;
}

function finish(store: RunStore, runId: string): void {
  store.db.prepare("UPDATE runs SET state='interrupted' WHERE run_id=?").run(runId);
}

afterEach(() => {
  for (const store of stores.splice(0).reverse()) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("durable hard cost accounting", () => {
  it("carries known and unresolved costs through multiple resumes without double settlement", () => {
    const store = database();
    const first = create(store);
    const known = store.costLedger.reserve(first, 0.004, 0.01, fence)!;
    expect(store.costLedger.settle(first, known, 0.0015)).toBe(true);
    expect(store.costLedger.settle(first, known, 0.0015)).toBe(false);
    const unknown = store.costLedger.reserve(first, 0.004, 0.01, fence)!;
    expect(store.costLedger.settle(first, unknown, null)).toBe(true);
    finish(store, first);
    const second = create(store, first);
    finish(store, second);
    const third = create(store, second);
    expect(store.costLedger.read(third)).toMatchObject({
      known: 0.0015, reserved: 0, unresolved: 0.004, unknown: true, unreserved: false, attempts: 2,
    });
    expect(store.costLedger.reserve(third, 0.005, 0.01, fence)).toBeNull();
  });

  it("retains a committed reservation after a worker disappears and the database is reopened", () => {
    const store = database();
    const first = create(store);
    expect(store.costLedger.reserve(first, 0.008048, 0.01, fence)).toBeTruthy();
    const reopened = open(store.dbPath);
    finish(reopened, first);
    const resumed = create(reopened, first);
    expect(reopened.costLedger.read(resumed)).toMatchObject({ reserved: 0, unresolved: 0.008048, unknown: true });
    expect(reopened.costLedger.reserve(resumed, 0.008048, 0.01, fence)).toBeNull();
    expect(store.costLedger.reserve(first, 0.001, 0.01, fence)).toBeNull();
  });

  it("fails closed for missing or malformed legacy balances", () => {
    const store = database();
    const first = create(store);
    store.db.prepare("DELETE FROM cost_balances WHERE run_id=?").run(first);
    finish(store, first);
    const resumed = create(store, first);
    expect(store.costLedger.read(resumed)).toBeNull();
    expect(store.costLedger.reserve(resumed, 0.001, 0.01, fence)).toBeNull();
    const corrupt = create(store);
    store.db.prepare("UPDATE cost_balances SET known='invalid' WHERE run_id=?").run(corrupt);
    expect(store.costLedger.reserve(corrupt, 0.001, 0.01, fence)).toBeNull();
  });

  it("isolates independent runs and serializes competing reservations for the same run", () => {
    const store = database();
    const other = open(store.dbPath);
    const first = create(store);
    const second = create(store);
    expect(store.costLedger.reserve(first, 0.008, 0.01, fence)).toBeTruthy();
    expect(other.costLedger.reserve(first, 0.008, 0.01, fence)).toBeNull();
    expect(other.costLedger.reserve(second, 0.008, 0.01, fence)).toBeTruthy();
    expect(other.costLedger.reserve(second, 0.001, 0.01, { ...fence, generation: 0 })).toBeNull();
  });
});
