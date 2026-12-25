import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  describeGateRequirements,
  parseGameMap,
  planBoard,
  type BoardState,
  type GameMap,
} from "../../src/intelligence/map/index.js";
import { IntelligenceSession } from "../../src/intelligence/runtime.js";
import type { Observation } from "../../src/contracts/observation.js";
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

function makeOpeningMap(): GameMap {
  return parseGameMap({
    schemaVersion: "1.0",
    gameId: "synthetic-opening",
    buildDigest: "a".repeat(64),
    rulesetVersion: "1",
    controls: { move: "drag", merge: "adjacent_edge_midpoint" },
    rules: [
      { id: "slide", type: "translation", directions: ["up", "down", "left", "right"], blockedBy: ["board_void", "occupied", "solid"] },
      { id: "merge", type: "union_footprint", requires: ["adjacent", "same_color"], mode: "explicit" },
    ],
    levels: [
      {
        id: "L11",
        topology: { kind: "masked_grid", rows: 5, cols: 6, mask: ["111111", "111111", "111111", "111111", "111111"] },
        gates: [
          {
            id: "g_yellow",
            outward: "down",
            boundaryCells: [[4, 1], [4, 2], [4, 3]],
            accepts: {
              all: [
                { op: "color_eq", value: "yellow" },
                { op: "fits_opening" },
                { op: "path_clear" },
              ],
            },
          },
        ],
        goal: { type: "all_pieces_exited" },
      },
    ],
  });
}

describe("opening-fit dead-end merge guard and oscillation detector", () => {
  it("reports gate opening span and penalizes merges wider than the matching gate", () => {
    const map = makeOpeningMap();
    const hints = describeGateRequirements(map.levels[0]!);
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("max width 3 cell(s)");

    const state: BoardState = {
      observationId: "obs_open_1",
      stateId: "obs_open_1",
      mapVersion: map.rulesetVersion,
      levelId: "L11",
      attempt: 1,
      phase: "playing",
      confidence: "inferred",
      pieces: [
        { id: "y1", color: "yellow", cells: [[1, 1], [1, 2]], lock: { status: "none" } },
        { id: "y2", color: "yellow", cells: [[1, 3], [1, 4]], lock: { status: "none" } },
        { id: "y3", color: "yellow", cells: [[3, 2]], lock: { status: "none" } },
      ],
      counters: { pieces: 3 },
      uncertainties: [],
    };
    const plan = planBoard(map, state, { strategy: "safe", maxStates: 200 });
    expect(plan.candidates.length).toBeGreaterThan(0);
    // Neither interim nor any candidate may start with merging y1+y2 into a 4-wide piece.
    expect(plan.candidates.some((c) => {
      const a = c.actions[0];
      return a?.kind === "merge" && ((a.pieceId === "y1" && a.otherPieceId === "y2") || (a.pieceId === "y2" && a.otherPieceId === "y1"));
    })).toBe(false);
    const first = plan.candidates[0]!.actions[0]!;
    expect(first.kind).not.toBe("merge");
  });

  it("detects inferred oscillation without cell progress and triggers loop advisory fallback", () => {
    const map = makeOpeningMap();
    const session = new IntelligenceSession(
      {
        map,
        mapVersion: map.rulesetVersion,
        scope,
        knowledge: { revision: 0, lessons: [] },
        mode: "auto",
        learn: true,
        strategy: "safe",
        branches: 1,
        allowSourceMap: true,
      } as never,
      "source-assisted",
    );
    const makeObs = (id: string): Observation => ({
      observationId: id,
      viewportCss: { width: 800, height: 600 },
      textSummary: "LEVEL 11",
    } as unknown as Observation);

    const stateA: BoardState = {
      observationId: "obs_a",
      stateId: "obs_a",
      mapVersion: map.rulesetVersion,
      levelId: "L11",
      attempt: 1,
      phase: "playing",
      confidence: "inferred",
      pieces: [{ id: "p0", color: "yellow", cells: [[1, 1]], lock: { status: "none" } }],
      counters: { pieces: 1 },
      uncertainties: [],
      calibration: {
        observationId: "obs_a",
        viewportCss: { width: 800, height: 600 },
        boardRect: { x: 100, y: 100, width: 600, height: 500 },
      },
    };
    const stateB: BoardState = {
      ...stateA,
      observationId: "obs_b",
      stateId: "obs_b",
      pieces: [{ id: "p0", color: "yellow", cells: [[1, 2]], lock: { status: "none" } }],
      calibration: { ...stateA.calibration!, observationId: "obs_b" },
    };
    const slideRight = { kind: "slide" as const, pieceId: "p0", direction: "right" as const, distanceCells: 1 };
    const slideLeft = { kind: "slide" as const, pieceId: "p0", direction: "left" as const, distanceCells: 1 };

    // First round trip A -> B -> A -> B with visibleChanged: true
    session.recordOutcome({ before: stateA, action: slideRight, expected: stateB }, { kind: "observed_change", visibleChanged: true });
    session.recordOutcome({ before: stateB, action: slideLeft, expected: stateA }, { kind: "observed_change", visibleChanged: true });
    session.recordOutcome({ before: stateA, action: slideRight, expected: stateB }, { kind: "observed_change", visibleChanged: true });
    session.recordOutcome({ before: stateB, action: slideLeft, expected: stateA }, { kind: "observed_change", visibleChanged: true });

    const obsC = makeObs("obs_c");
    expect(session.acceptVisionBoard(obsC, { levelId: "L11", pieces: stateA.pieces, boardRect: stateA.calibration!.boardRect })).toBe(true);
    const advisory = session.query(obsC);
    expect(advisory.status).toBe("guard_diverged");
    expect(advisory.lessons.some((l) => l.includes("LOOP DETECTED"))).toBe(true);
  });
});
