import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applicableLessons, describeLesson, LearningStore, scoreLearnedAction,
  type ActionExperience, type ExperienceBoard, type LearningScope, type LearningTerminal,
} from "../../src/intelligence/learning/index.js";

const scope: LearningScope = { projectId: "demo", buildDigest: "build-a", mapVersion: "map-v1" };

function board(observationId: string, placement: "blocked" | "open" | "exited", variant = false): ExperienceBoard {
  const row = variant ? 7 : 2;
  return {
    observationId, levelId: variant ? "different-layout" : "demo-level",
    pieces: [
      { id: variant ? "red-new" : "red-a", color: "red", cells: [[placement === "blocked" ? row : row - 1, 2]], lock: { status: "none" } },
      ...(placement !== "exited" ? [{ id: variant ? "blue-new" : "blue-a", color: "blue", cells: [[row + 1, 2]] as [number, number][], lock: { status: "none" as const } }] : []),
    ],
    legalExits: placement === "open" ? [{ pieceId: variant ? "blue-new" : "blue-a", gateId: variant ? "gate-alt" : "gate", gateColor: "blue" }] : [],
  };
}

function records(runId = "first", branchId = "safe", patches: [Partial<ActionExperience>, Partial<ActionExperience>] = [{}, {}]): [ActionExperience, ActionExperience] {
  const common = {
    runId, branchId, attempt: 1, mode: "visual-only", provenance: "observed",
    dispatched: true, guard: "passed", outcome: "observed_change", inputRevision: 0,
  } as const;
  return [{
    ...common, actionId: "slide-red", seq: 5, action: { kind: "slide", pieceId: "red-a", direction: "up", distanceCells: 1 },
    before: board("before-red", "blocked"), after: board("after-red", "open"), artifactRefs: ["frame-1"], ...patches[0],
  }, {
    ...common, actionId: "exit-blue", seq: 9, action: { kind: "exit", pieceId: "blue-a", gateId: "gate" },
    before: board("before-blue", "open"), after: board("after-blue", "exited"), artifactRefs: ["frame-2"], ...patches[1],
  }];
}

function terminal(runId = "first", branchId = "safe", patch: Partial<LearningTerminal> = {}): LearningTerminal {
  return { runId, branchId, state: "completed", goalVerification: "verified_pass", inputRevision: 0, sourceMode: "visual-only", ...patch };
}

describe("private evidence and post-run learning", () => {
  let dataDir: string;
  let store: LearningStore;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gt-intelligence-"));
    store = new LearningStore(dataDir);
  });
  afterEach(() => {
    store.close();
    fs.rmSync(dataDir, { force: true, recursive: true });
  });

  it("durably processes an actual slide/exit trace, and lifts the tactic on a different board without replay coordinates", () => {
    const initial = store.getSnapshot(scope);
    for (const record of records()) expect(store.record(scope, record)).toBe("recorded");
    expect(store.getSnapshot(scope).revision).toBe(0);
    const pending = store.queue(scope, terminal());
    expect(pending).toMatchObject({ status: "pending", evidenceRecords: 2, observedRecords: 2 });
    store.close();
    store = new LearningStore(dataDir);
    const report = store.processNext();
    expect(report).toMatchObject({ status: "completed", verifiedLessons: 1, publishedRevision: 1 });
    expect(store.getExperiences(scope, "first", "safe")).toHaveLength(2);
    expect(store.getReport(scope, "first", "safe")).toEqual(report);
    expect(store.finish(scope, terminal())).toEqual(report);
    expect(store.processNext()).toBeNull();

    const next = store.getSnapshot(scope);
    expect(next).toMatchObject({ revision: 1, priorRevision: 0 });
    const [lesson] = applicableLessons(next, { mode: "visual-only", board: board("fresh", "blocked", true) });
    expect(lesson).toMatchObject({
      strategy: { kind: "clear_blocker", blockerColor: "red", targetColor: "blue", gateColor: "blue" },
      evidence: [
        { actionId: "slide-red", artifactRefs: ["frame-1"], claims: "candidate" },
        { actionId: "exit-blue", artifactRefs: ["frame-2"], claims: "supports" },
      ],
    });
    expect(describeLesson(lesson!)).toMatch(/red blocker.*blue exit/);
    const query = {
      mode: "visual-only", action: { kind: "slide", pieceId: "red-new", direction: "up", distanceCells: 1 },
      before: board("fresh", "blocked", true), expected: board("prediction", "open", true),
    } as const;
    expect(scoreLearnedAction(initial, query)).toBe(0);
    expect(scoreLearnedAction(next, query)).toBe(1);
    expect(scoreLearnedAction(next, { ...query, expected: query.before })).toBe(0);
    expect(JSON.stringify(lesson)).not.toContain("cells");
    expect(store.getSnapshot(scope, initial.revision)).toEqual(initial);
  });

  it("does not promote predictions, seeded actions, an attempt boundary, or an unverified physical exit", () => {
    for (const [name, patches] of [
      ["hypothesis", [{ provenance: "hypothesis" }, {}]],
      ["seed", [{}, { provenance: "seeded" }]],
      ["retry", [{}, { attempt: 2 }]],
      ["wrong-piece", [{}, { after: board("unremoved", "open") }]],
      ["visual", [{}, { outcome: "visual_transition" }]],
    ] as const) {
      const lane = records(name, "safe", [{ ...patches[0] }, { ...patches[1] }]);
      for (const record of lane) store.record(scope, record);
      const report = store.finish(scope, terminal(name));
      expect(report.verifiedLessons).toBe(0);
    }
    expect(applicableLessons(store.getSnapshot(scope), { mode: "visual-only" })).toEqual([]);
  });

  it("keeps partial and unconfigured results honest while retaining verified local tactics", () => {
    for (const record of records()) store.record(scope, record);
    const result = store.finish(scope, terminal("first", "safe", { state: "cancelled", goalVerification: "not_verified" }));
    expect(result).toMatchObject({ terminal: { state: "cancelled", goalVerification: "not_verified" }, verifiedLessons: 1 });
    expect(store.getSnapshot(scope).lessons[0]?.status).toBe("observed_verified");
  });

  it("never combines two branch traces or lends source-assisted lessons to a black-box run", () => {
    const [slide, exit] = records();
    store.record(scope, slide);
    store.record(scope, { ...exit, branchId: "creative" });
    expect(store.finish(scope, terminal()).verifiedLessons).toBe(0);
    expect(store.finish(scope, terminal("first", "creative")).verifiedLessons).toBe(0);
    for (const record of records("source", "safe")) store.record(scope, { ...record, mode: "source-assisted" });
    expect(store.finish(scope, terminal("source", "safe", { sourceMode: "source-assisted" })).verifiedLessons).toBe(1);
    const knowledge = store.getSnapshot(scope);
    expect(applicableLessons(knowledge, { mode: "visual-only" })).toEqual([]);
    expect(applicableLessons(knowledge, { mode: "source-assisted" })).toHaveLength(1);
  });

  it("quarantines a witnessed contradictory exit, not a generic input/guard failure", () => {
    for (const record of records()) store.record(scope, record);
    store.finish(scope, terminal());
    for (const record of records("no-op", "safe", [
      { inputRevision: 1 }, { inputRevision: 1, guard: "failed", outcome: "failed", after: board("still-open", "open") },
    ])) store.record(scope, record);
    store.finish(scope, terminal("no-op", "safe", { inputRevision: 1, goalVerification: "verified_fail" }));
    expect(applicableLessons(store.getSnapshot(scope), { mode: "visual-only" })).toHaveLength(1);
    for (const record of records("reject", "safe", [
      { inputRevision: 2 }, { inputRevision: 2, guard: "failed", outcome: "failed", observedRejection: "gate_rejected", after: board("rejected", "open") },
    ])) store.record(scope, record);
    const report = store.finish(scope, terminal("reject", "safe", { inputRevision: 2, goalVerification: "verified_fail" }));
    expect(report.contradictedLessons).toBe(1);
    expect(applicableLessons(store.getSnapshot(scope), { mode: "visual-only" })).toEqual([]);
    expect(applicableLessons(store.getSnapshot(scope, 1), { mode: "visual-only" })).toHaveLength(1);
  });

  it("does not elide evidence on duplicate, terminal, scope, revision or rollback boundaries", () => {
    const [slide, exit] = records();
    expect(store.record(scope, slide)).toBe("recorded");
    expect(store.record(scope, slide)).toBe("duplicate");
    expect(() => store.record(scope, { ...slide, seenNever: true } as ActionExperience)).toThrow();
    expect(() => store.record(scope, { ...slide, seq: 8 })).toThrow(/conflicting/i);
    expect(() => store.record({ ...scope, mapVersion: "map-v2" }, exit)).toThrow(/identity/i);
    store.record(scope, exit);
    store.finish(scope, terminal());
    expect(() => store.record(scope, { ...exit, seq: 11, actionId: "too-late" })).toThrow(/terminal/i);
    expect(store.getSnapshot({ ...scope, buildDigest: "another" }).revision).toBe(0);
    expect(store.getSnapshot({ ...scope, mapVersion: "map-v2" }).revision).toBe(0);
    expect(() => store.getSnapshot({ ...scope, mapVersion: "map-v2" }, 1)).toThrow(/unknown/i);
    expect(store.listRevisions(scope).map((r) => r.revision)).toEqual([1]);
    expect(store.activateRevision(scope, 0).lessons).toEqual([]);
    expect(store.getSnapshot(scope).revision).toBe(0);
    expect(store.activateRevision(scope, 1).lessons).toHaveLength(1);
    expect(store.getSnapshot(scope).revision).toBe(1);
  });

  it("drains queued jobs once with independent connections and merges onto the latest compatible revision", () => {
    const second = new LearningStore(dataDir);
    try {
      for (const record of records()) store.record(scope, record);
      for (const record of records("second")) second.record(scope, record);
      store.queue(scope, terminal());
      second.queue(scope, terminal("second"));
      expect(second.processNext()?.publishedRevision).toBe(1);
      expect(store.processNext()?.publishedRevision).toBe(2);
      expect(second.processNext()).toBeNull();
      const snapshot = second.getSnapshot(scope);
      expect(snapshot).toMatchObject({ revision: 2, priorRevision: 1 });
      expect(snapshot.lessons[0]?.evidence.map((x) => x.runId)).toEqual(["first", "first", "second", "second"]);
    } finally { second.close(); }
  });

  it("records unresolved terminal evidence without manufacturing a revision, and rejects changes to the frozen input", () => {
    const [slide] = records();
    store.record(scope, { ...slide, provenance: "hypothesis" });
    expect(store.finish(scope, terminal("first", "safe", { state: "interrupted", goalVerification: null })))
      .toMatchObject({ status: "completed", evidenceRecords: 1, observedRecords: 0, publishedRevision: null });
    expect(store.getSnapshot(scope).revision).toBe(0);
    const [another] = records("other");
    store.record(scope, { ...another, inputRevision: 9 });
    expect(() => store.queue(scope, terminal("other"))).toThrow(/frozen learning revision/i);
    expect(store.getReport(scope, "other", "safe")).toBeNull();
  });
});
