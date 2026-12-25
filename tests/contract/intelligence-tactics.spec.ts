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
      outcome: { kind: "no_meaningful_change", visibleChanged: false },
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      levelKey: "L07",
      kind: "avoid_dead_action",
      outcome: "fail",
    });

    // An `uncertain` outcome (e.g. missing after-observation) must NOT become a durable negative tactic.
    const uncertain = extractTacticSignals({
      boardFingerprint: "fp_1",
      action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
      before: boardBefore,
      expected: boardAfterOpenExit,
      outcome: { kind: "uncertain", visibleChanged: false },
    });
    expect(uncertain).toHaveLength(0);
  });

  it("extracts cross-level clear_blocker and exit_first tactics from observed changes", () => {
    const blockerSignals = extractTacticSignals({
      boardFingerprint: "fp_1",
      action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
      before: boardBefore,
      expected: boardAfterOpenExit,
      outcome: { kind: "observed_change", visibleChanged: true },
      verified: true,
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
      verified: true,
    });
    expect(exitSignals).toHaveLength(1);
    expect(exitSignals[0]).toMatchObject({
      levelKey: "*",
      kind: "exit_first",
      outcome: "success",
      rule: { pieceColor: "blue", gateColor: "blue" },
    });

    // Unverified positive transitions must NOT persist cross-level positive tactics.
    const unverifiedExit = extractTacticSignals({
      boardFingerprint: "fp_2",
      action: { kind: "exit", pieceId: "target", gateId: "gate_blue" },
      before: boardAfterOpenExit,
      expected: null,
      outcome: { kind: "observed_change", visibleChanged: true },
      verified: false,
    });
    expect(unverifiedExit).toHaveLength(0);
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
        verified: true,
      });
      const exitSignals = extractTacticSignals({
        boardFingerprint: "fp_exit",
        action: { kind: "exit", pieceId: "target", gateId: "gate_blue" },
        before: boardAfterOpenExit,
        expected: null,
        outcome: { kind: "observed_change", visibleChanged: true },
        verified: true,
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

  it("emits CAMPAIGN GUARD hints on Daily Puzzle and Out of Lives dialogs", () => {
    const map = makeOpeningMap();
    const session = new IntelligenceSession(
      {
        map,
        mapVersion: map.rulesetVersion,
        sourcePath: "synthetic",
        scope,
        knowledge: { revision: 0, lessons: [] },
        mode: "auto",
        learn: true,
        allowSourceMap: true,
        strategy: "safe",
        branches: 1,
      },
      "source-assisted",
    );
    const outOfLives = session.query({
      observationId: "obs_lives",
      viewportCss: { width: 800, height: 600 },
      textSummary: "Out of Lives — Play Free Daily Puzzle",
    } as unknown as Observation);
    expect(outOfLives.lessons.some((l) => l.includes("CAMPAIGN GUARD") && l.includes("Daily Puzzle"))).toBe(true);

    const daily = session.query({
      observationId: "obs_daily",
      viewportCss: { width: 800, height: 600 },
      textSummary: "LEVEL ★ 0 5 1,143 seal",
    } as unknown as Observation);
    expect(daily.lessons.some((l) => l.includes("CAMPAIGN GUARD") && l.includes("LEVEL ★"))).toBe(true);
  });

  it("persists DEADLOCK MEMORY across reset within the same level", () => {
    const map = makeOpeningMap();
    const session = new IntelligenceSession(
      {
        map,
        mapVersion: map.rulesetVersion,
        sourcePath: "synthetic",
        scope,
        knowledge: { revision: 0, lessons: [] },
        mode: "auto",
        learn: true,
        allowSourceMap: true,
        strategy: "safe",
        branches: 1,
      },
      "source-assisted",
    );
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
    const slideRight = { kind: "slide" as const, pieceId: "p0", direction: "right" as const, distanceCells: 1 };
    const stateB: BoardState = {
      ...stateA,
      observationId: "obs_b",
      stateId: "obs_b",
      pieces: [{ id: "p0", color: "yellow", cells: [[1, 2]], lock: { status: "none" } }],
      calibration: { ...stateA.calibration!, observationId: "obs_b" },
    };
    session.recordOutcome({ before: stateA, action: slideRight, expected: stateB }, { kind: "observed_change", visibleChanged: true });
    // Deadlock dialog triggers dead-end memory for the preceding inferred move.
    const deadlockObs = {
      observationId: "obs_dl",
      viewportCss: { width: 800, height: 600 },
      textSummary: "No Way Out! Piece can't reach its gate",
    } as unknown as Observation;
    const dlAdv = session.query(deadlockObs);
    expect(dlAdv.lessons.some((l) => l.includes("DEADLOCK DIALOG DETECTED"))).toBe(true);

    // After Reset (scopeChanged), DEADLOCK MEMORY stays active for L11 and suppresses that action.
    session.recordOutcome({ before: stateA, action: slideRight, expected: stateB }, { kind: "observed_change", visibleChanged: true, scopeChanged: true });
    const obsReset = {
      observationId: "obs_reset",
      viewportCss: { width: 800, height: 600 },
      textSummary: "LEVEL 11",
    } as unknown as Observation;
    expect(session.acceptVisionBoard(obsReset, { levelId: "L11", pieces: stateA.pieces, boardRect: stateA.calibration!.boardRect })).toBe(true);
    const resetAdv = session.query(obsReset);
    expect(resetAdv.lessons.some((l) => l.includes("DEADLOCK MEMORY on L11"))).toBe(true);
    expect(resetAdv.candidates.every((c) => JSON.stringify(c.actions[0]) !== JSON.stringify(slideRight))).toBe(true);
  });

  it("backjumps to hard-prune dead-end transitions, triggers helper after 2 failures, and ranks negative tactics first", () => {
    const map = makeOpeningMap();
    const session = new IntelligenceSession(
      {
        map,
        mapVersion: map.rulesetVersion,
        sourcePath: "synthetic",
        scope,
        knowledge: { revision: 0, lessons: [] },
        mode: "auto",
        learn: true,
        allowSourceMap: true,
        strategy: "safe",
        branches: 1,
      },
      "source-assisted",
    );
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
    const status = session.confirm({ before: stateA, action: slideRight, expected: stateB }, stateB, true);
    expect(status).toBe("passed");
    expect(session.counters.canvasVerifiedTransitions).toBe(1);
    expect(session.counters.verifiedTransitions).toBe(1);

    session.recordOutcome({ before: stateA, action: slideRight, expected: stateB }, { kind: "observed_change", visibleChanged: true });
    const sig1 = session.recordEpisodeFailure("obs_fail_1", "deadlock", "L11");
    expect(sig1?.kind).toBe("dead_end_transition");
    expect(session.getLevelFailures("L11")).toBe(1);
    // Repeated screenshot of the same open deadlock modal must NOT double-count or block a second move.
    const dupSameEpisode = session.recordEpisodeFailure("obs_fail_2", "deadlock", "L11");
    expect(dupSameEpisode).toBeNull();
    expect(session.getLevelFailures("L11")).toBe(1);
    // Once a new move succeeds (leaving the modal), a subsequent deadlock counts as episode #2.
    session.recordOutcome({ before: stateB, action: { kind: "slide", pieceId: "p0", direction: "left", distanceCells: 1 }, expected: stateA }, { kind: "observed_change", visibleChanged: true });
    const sig2 = session.recordEpisodeFailure("obs_fail_3", "deadlock", "L11");
    expect(sig2?.kind).toBe("dead_end_transition");
    expect(session.getLevelFailures("L11")).toBe(2);

    const obsAfter = {
      observationId: "obs_after",
      viewportCss: { width: 800, height: 600 },
      textSummary: "LEVEL 11 Moves 0 Pieces 1",
    } as unknown as Observation;
    expect(session.acceptVisionBoard(obsAfter, { levelId: "L11", pieces: stateA.pieces, boardRect: stateA.calibration!.boardRect })).toBe(true);
    const adv = session.query(obsAfter);
    expect(adv.helperRecommended).toBe(true);
    expect(adv.levelFailureCount).toBe(2);
    // After 2+ failures, auto-pilot suspends hijacking so the LLM drives.
    expect(session.planned(obsAfter)).toBeNull();

    const ranked = describeTopTactics([
      {
        id: "pos1",
        scopeKey: "s",
        levelKey: "*",
        kind: "exit_first",
        signature: "pos",
        rule: {},
        description: "POSITIVE EXIT FIRST",
        successCount: 10,
        failCount: 0,
        confidence: 0.92,
        lastRunId: "r1",
        updatedAt: "2026-12-25T10:00:00Z",
      },
      {
        id: "neg1",
        scopeKey: "s",
        levelKey: "L11",
        kind: "dead_end_transition",
        signature: "neg",
        rule: {},
        description: "NEGATIVE DEAD END",
        successCount: 0,
        failCount: 5,
        confidence: 0.14,
        lastRunId: "r1",
        updatedAt: "2026-12-25T11:00:00Z",
      },
    ], "L11", 5);
    expect(ranked[0]).toBe("NEGATIVE DEAD END");
  });

  it("does not classify successful canvas drags with unchanged DOM as negative tactics", () => {
    const canvasMove = extractTacticSignals({
      boardFingerprint: "fp_canvas",
      action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
      before: boardBefore,
      expected: boardAfterOpenExit,
      outcome: { kind: "visual_transition", visibleChanged: false, boardPixelRatio: 0.025 },
      dispatched: true,
    });
    expect(canvasMove).toHaveLength(0);

    const trueNoOp = extractTacticSignals({
      boardFingerprint: "fp_noop",
      action: { kind: "slide", pieceId: "blocker", direction: "right", distanceCells: 1 },
      before: boardBefore,
      expected: boardAfterOpenExit,
      outcome: { kind: "no_meaningful_change", visibleChanged: false, boardPixelRatio: 0 },
      dispatched: true,
    });
    expect(trueNoOp).toHaveLength(1);
    expect(trueNoOp[0]?.kind).toBe("avoid_dead_action");
  });

  it("queues DOM-detected deadlock signals once per episode via drainPendingDeadEndSignals", () => {
    const map = makeOpeningMap();
    const session = new IntelligenceSession(
      {
        map,
        mapVersion: map.rulesetVersion,
        sourcePath: "synthetic",
        scope,
        knowledge: { revision: 0, lessons: [] },
        mode: "auto",
        learn: true,
        allowSourceMap: true,
        strategy: "safe",
        branches: 1,
      },
      "source-assisted",
    );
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
    const slideRight = { kind: "slide" as const, pieceId: "p0", direction: "right" as const, distanceCells: 1 };
    session.recordOutcome({ before: stateA, action: slideRight, expected: stateA }, { kind: "visual_transition", visibleChanged: false, boardPixelRatio: 0.02 });
    session.query({ observationId: "obs_d1", viewportCss: { width: 800, height: 600 }, textSummary: "No Way Out!" } as unknown as Observation);
    session.query({ observationId: "obs_d2", viewportCss: { width: 800, height: 600 }, textSummary: "No Way Out!" } as unknown as Observation);
    const drained = session.drainPendingDeadEndSignals();
    expect(drained).toHaveLength(1);
    expect(drained[0]?.kind).toBe("dead_end_transition");
    expect(session.drainPendingDeadEndSignals()).toHaveLength(0);
  });

  it("keeps reconcileCanvas single-counted and model deadlock claims non-durable", () => {
    const map = makeOpeningMap();
    const session = new IntelligenceSession(
      {
        map,
        mapVersion: map.rulesetVersion,
        sourcePath: "synthetic",
        scope,
        knowledge: { revision: 0, lessons: [] },
        mode: "auto",
        learn: true,
        allowSourceMap: true,
        strategy: "safe",
        branches: 1,
      },
      "source-assisted",
    );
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
    // Initial confirm leaves mappedActions=1, inferredActions=1.
    expect(session.confirm({ before: stateA, action: slideRight, expected: stateB }, null, true)).toBe("unverified");
    // Deferred scanner reconciliation updates verifiedTransitions without double-counting mappedActions/inferredActions.
    expect(session.reconcileCanvas({ before: stateA, action: slideRight, expected: stateB }, stateB, true)).toBe("passed");
    expect(session.counters.mappedActions).toBe(1);
    expect(session.counters.inferredActions).toBe(1);
    expect(session.counters.verifiedTransitions).toBe(1);
    expect(session.counters.canvasVerifiedTransitions).toBe(1);

    // Model-only deadlock claim bumps in-run failure count without persisting any dead_end_transition.
    session.noteModelDeadlockClaim("obs_m1", "L11");
    expect(session.getLevelFailures("L11")).toBe(1);
    expect(session.drainPendingDeadEndSignals()).toHaveLength(0);
  });
});
