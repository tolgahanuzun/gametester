import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LearningStore,
  describeTopTactics,
  extractTacticSignals,
  scoreActionWithTactics,
  type ExperienceBoard,
  type LearningScope,
} from "../../src/intelligence/learning/index.js";

const scope: LearningScope = {
  projectId: "proj_tactics",
  buildDigest: "digest_1",
  mapVersion: "map_1",
};

const boardBefore: ExperienceBoard = {
  observationId: "obs_1",
  levelId: "L07",
  pieces: [
    { id: "blocker", color: "yellow", cells: [[1, 1]], lock: { status: "none" } },
    { id: "target", color: "blue", cells: [[2, 1]], lock: { status: "none" } },
  ],
  legalExits: [],
};

const boardAfterOpenExit: ExperienceBoard = {
  observationId: "obs_2",
  levelId: "L07",
  pieces: [
    { id: "blocker", color: "yellow", cells: [[1, 2]], lock: { status: "none" } },
    { id: "target", color: "blue", cells: [[2, 1]], lock: { status: "none" } },
  ],
  legalExits: [{ pieceId: "target", gateId: "gate_blue", gateColor: "blue" }],
};

describe("persistent tactic pool", () => {
  it("extracts avoid_dead_action when an action produces no visible change", () => {
    const signals = extractTacticSignals({
      boardFingerprint: "fp_1",
      action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
      before: boardBefore,
      expected: boardAfterOpenExit,
      outcome: { kind: "uncertain", visibleChanged: false },
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      levelKey: "L07",
      kind: "avoid_dead_action",
      outcome: "fail",
    });
  });

  it("extracts cross-level clear_blocker and exit_first tactics from observed changes", () => {
    const blockerSignals = extractTacticSignals({
      boardFingerprint: "fp_1",
      action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
      before: boardBefore,
      expected: boardAfterOpenExit,
      outcome: { kind: "observed_change", visibleChanged: true },
    });
    expect(blockerSignals).toHaveLength(1);
    expect(blockerSignals[0]).toMatchObject({
      levelKey: "*",
      kind: "clear_blocker",
      outcome: "success",
      rule: { blockerColor: "yellow", targetColor: "blue", gateColor: "blue" },
    });

    const exitSignals = extractTacticSignals({
      boardFingerprint: "fp_2",
      action: { kind: "exit", pieceId: "target", gateId: "gate_blue" },
      before: boardAfterOpenExit,
      expected: null,
      outcome: { kind: "observed_change", visibleChanged: true },
    });
    expect(exitSignals).toHaveLength(1);
    expect(exitSignals[0]).toMatchObject({
      levelKey: "*",
      kind: "exit_first",
      outcome: "success",
      rule: { pieceColor: "blue", gateColor: "blue" },
    });
  });

  it("persists tactics across LearningStore restarts and scores planner actions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-tactics-"));
    try {
      const s1 = new LearningStore(dir);
      const deadSignals = extractTacticSignals({
        boardFingerprint: "fp_dead",
        action: { kind: "slide", pieceId: "blocker", direction: "left", distanceCells: 1 },
        before: boardBefore,
        expected: null,
        outcome: { kind: "no_meaningful_change", visibleChanged: false },
      });
      const blockerSignals = extractTacticSignals({
        boardFingerprint: "fp_open",
        action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
        before: boardBefore,
        expected: boardAfterOpenExit,
        outcome: { kind: "observed_change", visibleChanged: true },
      });
      const exitSignals = extractTacticSignals({
        boardFingerprint: "fp_exit",
        action: { kind: "exit", pieceId: "target", gateId: "gate_blue" },
        before: boardAfterOpenExit,
        expected: null,
        outcome: { kind: "observed_change", visibleChanged: true },
      });
      for (const sig of [...deadSignals, ...blockerSignals, ...exitSignals]) {
        s1.recordTactic(scope, "run_1", sig);
      }
      s1.close();

      const s2 = new LearningStore(dir);
      const loaded = s2.listTactics(scope);
      expect(loaded).toHaveLength(3);

      expect(
        scoreActionWithTactics(loaded, {
          levelId: "L07",
          boardFingerprint: "fp_dead",
          action: { kind: "slide", pieceId: "blocker", direction: "left", distanceCells: 1 },
          before: boardBefore,
          expected: boardAfterOpenExit,
        }),
      ).toBe(-1);

      expect(
        scoreActionWithTactics(loaded, {
          levelId: "L13",
          boardFingerprint: "fp_other",
          action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
          before: { ...boardBefore, levelId: "L13" },
          expected: { ...boardAfterOpenExit, levelId: "L13" },
        }),
      ).toBeGreaterThan(0);

      expect(
        scoreActionWithTactics(loaded, {
          levelId: "L13",
          boardFingerprint: "fp_exit_other",
          action: { kind: "exit", pieceId: "target", gateId: "gate_blue" },
          before: { ...boardAfterOpenExit, levelId: "L13" },
          expected: { ...boardAfterOpenExit, levelId: "L13", pieces: [], legalExits: [] },
        }),
      ).toBeGreaterThan(0);

      const hints = describeTopTactics(loaded, "L07", 5);
      expect(hints[0]).toContain("Avoid repeating");
      expect(hints.length).toBe(3);
      s2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
