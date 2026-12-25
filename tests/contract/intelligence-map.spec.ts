import { describe, expect, it } from "vitest";
import {
  cellCenter,
  listLegalActions,
  listLegalExits,
  matchesPredictedBoard,
  parseBoardState,
  parseGameMap,
  planBoard,
  pointToCell,
  resolveCalibration,
  toBrowserAction,
  validateSemanticAction,
  type BoardState,
  type Cell,
  type GameMap,
  type SemanticAction,
} from "../../src/intelligence/map/index.js";

const digest = "a".repeat(64);
const viewportCss = { width: 600, height: 360 };
const rules = [{
  id: "slide", type: "translation", directions: ["up", "down", "left", "right"],
  blockedBy: ["board_void", "occupied", "solid"],
}];

function fixture(redCanExitDirectly = false): GameMap {
  return parseGameMap({
    schemaVersion: "1.0",
    gameId: "synthetic-corridor",
    buildDigest: digest,
    rulesetVersion: "1",
    controls: { move: "drag", merge: "adjacent_edge_midpoint" },
    rules,
    levels: [{
      id: "corridor",
      topology: {
        kind: "masked_grid", rows: 3, cols: 6,
        mask: ["000100", "111111", redCanExitDirectly ? "000100" : "000000"],
      },
      gates: [{
        id: "blue-out", boundaryCells: [[1, 5]], outward: "right",
        accepts: { all: [{ op: "color_eq", value: "blue" }, { op: "path_clear" }] },
      }, {
        id: "red-out",
        boundaryCells: redCanExitDirectly ? [[2, 3]] : [[1, 0]],
        outward: redCanExitDirectly ? "down" : "left",
        accepts: { all: [{ op: "color_eq", value: "red" }] },
      }],
      goal: { type: "all_pieces_exited" },
      calibration: { viewportCss, boardRect: { x: 0.1, y: 0.2, width: 0.8, height: 0.6 } },
    }],
  }, { expectedBuildDigest: digest });
}

function board(map: GameMap, pieces: Array<{
  id: string; color: string; cells: Cell[]; shape?: string; lock?: "none" | "locked" | "unknown";
}>): BoardState {
  return parseBoardState({
    stateId: "state-1", mapVersion: map.rulesetVersion, levelId: map.levels[0]!.id,
    attempt: 1, observationId: "obs-1", phase: "playing", confidence: "observed",
    pieces: pieces.map(({ lock, ...piece }) => ({ ...piece, lock: { status: lock ?? "none" } })),
    counters: { pieces: pieces.length, moves: 0 },
  }, map);
}

function corridorBoard(map: GameMap): BoardState {
  return board(map, [
    { id: "b", color: "blue", cells: [[1, 1]] },
    { id: "r", color: "red", cells: [[1, 3]] },
  ]);
}

const budget = { maxMillis: 900, maxStates: 4000 };

describe("private declarative grid maps", () => {
  it("pins build identity and rejects unknown or executable schema fields", () => {
    const map = fixture();
    expect(parseGameMap(map, { expectedBuildDigest: digest })).toEqual(map);
    expect(() => parseGameMap(map, { expectedBuildDigest: "b".repeat(64) })).toThrow(/build digest/);
    expect(() => parseGameMap({ ...map, script: "ignored" })).toThrow(/Invalid game map/);
    expect(() => parseGameMap({ ...map, schemaVersion: "2.0" })).toThrow(/schemaVersion/);
    expect(() => parseGameMap({
      ...map, visibleDom: { boardSelector: "#board", pieceSelector: ".piece", levelSelector: "#level", palette: {}, read: "x" },
    })).toThrow(/visibleDom/);
    expect(parseGameMap({ ...map, checkpoint: {
      localStorageKeys: ["fixture:progress"], clock: "reset-at-level-entry",
    } }).checkpoint?.localStorageKeys).toEqual(["fixture:progress"]);
    expect(() => parseGameMap({ ...map, checkpoint: { localStorageKeys: ["fixture", "fixture"] } })).toThrow(/Duplicate progress key/);
  });

  it("rejects internal/overlapping/discontinuous openings, ragged masks and missing collision rules", () => {
    const map = fixture();
    const level = map.levels[0]!;
    const [g1, g2] = level.gates;
    expect(() => parseGameMap({
      ...map, levels: [{ ...level, gates: [{ ...g1, boundaryCells: [[1, 4]] }, g2] }],
    })).toThrow(/outside the board/);
    expect(() => parseGameMap({
      ...map, levels: [{ ...level, gates: [g1, { ...g1, id: "duplicate-opening" }] }],
    })).toThrow(/overlap/);
    expect(() => parseGameMap({
      ...map, levels: [{ ...level, gates: [{ ...g1, boundaryCells: [[1, 5], [3, 5]] }, g2] }],
    })).toThrow(/contiguous/);
    expect(() => parseGameMap({
      ...map, levels: [{ ...level, topology: { ...level.topology, mask: ["0", "111111", "000000"] } }],
    })).toThrow(/Mask dimensions/);
    expect(() => parseGameMap({
      ...map, rules: [{ ...rules[0], blockedBy: ["occupied", "occupied", "solid"] }],
    })).toThrow(/collision checks/);
  });

  it("rejects stale, contradictory and non-playable board observations", () => {
    const map = fixture();
    const state = corridorBoard(map);
    expect(() => parseBoardState(state, map, { observationId: "obs-other" })).toThrow(/current observation/);
    expect(() => parseBoardState({ ...state, counters: { pieces: 3 } }, map)).toThrow(/piece counts disagree/);
    expect(() => board(map, [{ id: "out", color: "red", cells: [[0, 2]] }])).toThrow(/outside the board/);
    expect(() => board(map, [{ id: "gap", color: "red", cells: [[1, 1], [1, 3]] }])).toThrow(/connected/);
    expect(() => board(map, [
      { id: "a", color: "blue", cells: [[1, 2]] }, { id: "b", color: "red", cells: [[1, 2]] },
    ])).toThrow(/overlaps/);
    expect(planBoard(map, { ...state, confidence: "unknown" }, budget)).toMatchObject({ status: "unknown", candidates: [] });
    expect(planBoard(map, { ...state, uncertainties: ["Unobserved aperture"] }, budget)).toMatchObject({
      status: "unknown", candidates: [], stopReason: "unknown_state",
    });
  });
});

describe("semantic transition search", () => {
  it("first exits the blocking red piece when its own gate is clear", () => {
    const map = fixture(true);
    const state = corridorBoard(map);
    expect(listLegalExits(map, state)).toEqual([{ pieceId: "r", gateId: "red-out", gateColor: "red" }]);
    expect(validateSemanticAction(map, state, { kind: "exit", pieceId: "b", gateId: "blue-out" })).toBeNull();
    const route = planBoard(map, state, budget);
    expect(route).toMatchObject({ status: "route_found", basedOn: { stateId: "state-1", observationId: "obs-1" } });
    expect(route.candidates[0]?.actions).toEqual([
      { kind: "exit", pieceId: "r", gateId: "red-out" },
      { kind: "exit", pieceId: "b", gateId: "blue-out" },
    ]);
    expect(route.candidates[0]?.expected).toMatchObject({ confidence: "inferred", phase: "complete", pieces: [] });
  });

  it("temporarily moves a blocker away, exits blue, restores the blocker, then exits red", () => {
    const map = fixture();
    const state = corridorBoard(map);
    expect(listLegalExits(map, state)).toEqual([]);
    const plan = planBoard(map, state, { ...budget, strategy: "creative" });
    expect(plan.status).toBe("route_found");
    const candidate = plan.candidates[0]!;
    expect(candidate.actions).toEqual([
      { kind: "slide", pieceId: "r", direction: "up", distanceCells: 1 },
      { kind: "exit", pieceId: "b", gateId: "blue-out" },
      { kind: "slide", pieceId: "r", direction: "down", distanceCells: 1 },
      { kind: "exit", pieceId: "r", gateId: "red-out" },
    ]);
    expect(candidate.reason).toMatch(/opens the path for blue piece b to gate blue-out/);
    let next = state;
    for (const action of candidate.actions) {
      const result = validateSemanticAction(map, next, action);
      expect(result).not.toBeNull();
      next = result!;
    }
    expect(next).toEqual(candidate.expected);
    expect(matchesPredictedBoard(next, next)).toBe(false);
    expect(matchesPredictedBoard(next, { ...next, confidence: "observed", observationId: "obs-later" })).toBe(true);
    expect(matchesPredictedBoard(next, { ...next, confidence: "observed", attempt: 2, observationId: "obs-later" })).toBe(false);
    expect(matchesPredictedBoard(next, { ...next, confidence: "observed" })).toBe(false);
  });

  it("does not invent diagonal, directional, lock or through-blocker moves", () => {
    const map = fixture();
    const state = corridorBoard(map);
    const illegal: SemanticAction[] = [
      { kind: "slide", pieceId: "b", direction: "right", distanceCells: 3 },
      { kind: "slide", pieceId: "r", direction: "up", distanceCells: 2 },
      { kind: "exit", pieceId: "b", gateId: "red-out" },
      { kind: "merge", pieceId: "b", otherPieceId: "r" },
      { kind: "unlock", pieceId: "r" },
    ];
    for (const action of illegal) expect(validateSemanticAction(map, state, action)).toBeNull();
    const uncertain = { ...state, pieces: state.pieces.map((p) => ({ ...p, lock: { status: "unknown" as const } })) };
    expect(listLegalActions(map, uncertain)).toEqual([]);
    expect(planBoard(map, { ...state, clock: { remainingSeconds: 0, source: "visible_hud" } }, budget).candidates).toEqual([]);

    const level = map.levels[0]!;
    const directed = parseGameMap({
      ...map,
      levels: [{ ...level, topology: { ...level.topology, edges: [{ from: [1, 1], to: [1, 2] }] } }],
    });
    expect(listLegalActions(directed, corridorBoard(directed))).toEqual([
      { kind: "slide", pieceId: "b", direction: "right", distanceCells: 1 },
    ]);
  });

  it("handles an irregular board and a merge needed for an allowed shape", () => {
    const map = parseGameMap({
      schemaVersion: "1.0", gameId: "shape-puzzle", buildDigest: digest, rulesetVersion: "1",
      controls: { move: "drag", merge: "adjacent_edge_midpoint" },
      rules: [...rules, { id: "merge", type: "union_footprint", requires: ["adjacent", "same_color"], mode: "explicit" }],
      shapePatterns: [{ label: "L", cells: [[0, 0], [1, 0], [1, 1]] }],
      levels: [{
        id: "heart", topology: { kind: "masked_grid", rows: 5, cols: 7, mask: ["0110110", "1111111", "1111111", "0111110", "0011100"] },
        gates: [{
          id: "green-exit", boundaryCells: [[4, 2], [4, 3], [4, 4]], outward: "down",
          accepts: { all: [{ op: "color_eq", value: "green" }, { op: "min_cells", value: 3 }, { op: "shape_in", values: ["L", "T"] }] },
        }],
        goal: { type: "all_pieces_exited" },
      }],
    });
    const state = board(map, [
      { id: "left", cells: [[2, 2], [3, 2]], color: "green" },
      { id: "right", cells: [[3, 3]], color: "green" },
    ]);
    expect(listLegalExits(map, state)).toEqual([]);
    const solved = planBoard(map, state, budget);
    expect(solved.status).toBe("route_found");
    expect(solved.candidates[0]?.actions).toEqual([
      { kind: "merge", pieceId: "left", otherPieceId: "right" },
      { kind: "exit", pieceId: "left", gateId: "green-exit" },
    ]);
    expect(solved.candidates[0]?.steps[0]?.expected.pieces).toMatchObject([{ shape: "L" }]);
    expect(() => board(map, [{ id: "shape", cells: [[2, 2], [3, 2], [3, 3]], color: "green", shape: "T" }])).toThrow(/conflicts/);
    const noShapes = parseGameMap({ ...map, shapePatterns: [] });
    const merged = board(noShapes, [{ id: "shape", cells: [[2, 2], [3, 2], [3, 3]], color: "green" }]);
    expect(validateSemanticAction(noShapes, merged, { kind: "exit", pieceId: "shape", gateId: "green-exit" })).toBeNull();
  });

  it("safe and creative prefer different valid routes when an alternative merge is possible", () => {
    const map = parseGameMap({
      ...fixture(true),
      rules: [...rules, { id: "merge", type: "union_footprint", requires: ["adjacent", "same_color"], mode: "explicit" }],
      levels: [{
        id: "line", topology: { kind: "masked_grid", rows: 1, cols: 5, mask: ["11111"] },
        gates: [{ id: "gate", boundaryCells: [[0, 4]], outward: "right", accepts: { all: [{ op: "color_eq", value: "red" }] } }],
        goal: { type: "all_pieces_exited" },
      }],
    });
    const state = board(map, [
      { id: "first", color: "red", cells: [[0, 1]] },
      { id: "second", color: "red", cells: [[0, 2]] },
    ]);
    const safe = planBoard(map, state, { ...budget, strategy: "safe" });
    const creative = planBoard(map, state, { ...budget, strategy: "creative" });
    expect(safe.candidates[0]).toMatchObject({ completeInSimulation: true, actions: [
      { kind: "exit", pieceId: "second", gateId: "gate" }, { kind: "exit", pieceId: "first", gateId: "gate" },
    ] });
    expect(creative.candidates[0]).toMatchObject({ completeInSimulation: true, actions: [
      { kind: "merge", pieceId: "first", otherPieceId: "second" }, { kind: "exit", pieceId: "first", gateId: "gate" },
    ] });
  });

  it("only uses a selected known unlock ability with resources and a locked target", () => {
    const map = parseGameMap({
      ...fixture(true), rules: [...rules, {
        id: "free", type: "ability", requires: ["valid_locked_target", "resource_available"], expectedEffect: "remove_lock",
      }],
    });
    const state = board(map, [{ id: "r", color: "red", cells: [[1, 3]], lock: "locked" }]);
    const action = { kind: "unlock", pieceId: "r" } as const;
    expect(validateSemanticAction(map, state, action)).toBeNull();
    state.abilities = { unlock: { available: true, selected: true, validTargetCount: 1, remainingUses: 1 } };
    expect(validateSemanticAction(map, state, action)).toMatchObject({
      abilities: { unlock: { available: false, selected: false, remainingUses: 0 } },
      pieces: [{ lock: { status: "none" } }],
    });
  });

  it("respects computational search budget without reporting a completed goal", () => {
    const map = fixture();
    const state = corridorBoard(map);
    const plan = planBoard(map, state, { ...budget, maxStates: 2 });
    expect(plan.exploredStates).toBeLessThanOrEqual(2);
    expect(plan.stopReason).toBe("state_budget");
    expect(plan.candidates.every((c) => !c.completeInSimulation)).toBe(true);
    const illegal = { kind: "slide", pieceId: "b", direction: "right", distanceCells: 4 } as const;
    const biased = planBoard(map, state, { ...budget, scoreAction: () => Infinity });
    expect(biased.status).toBe("route_found");
    expect(biased.candidates.some((c) => JSON.stringify(c.actions[0]) === JSON.stringify(illegal))).toBe(false);
  });
});

describe("semantic browser geometry", () => {
  it("round-trips visible centers, rejects stale or resized calibration and moves actual pieces", () => {
    const map = fixture();
    const state = corridorBoard(map);
    const level = map.levels[0]!;
    const calibration = resolveCalibration(level, { viewportCss, observationId: state.observationId })!;
    expect(pointToCell(level, calibration, cellCenter(level, calibration, [1, 3])!)).toEqual([1, 3]);
    expect(resolveCalibration(level, { viewportCss: { width: 390, height: 844 }, observationId: state.observationId })).toBeNull();
    const move = { kind: "slide", pieceId: "r", direction: "up", distanceCells: 1 } as const;
    expect(toBrowserAction(map, state, move, { ...calibration, observationId: "stale" })).toBeNull();
    expect(toBrowserAction(map, { ...state, confidence: "inferred" }, move, calibration)).toBeNull();
    expect(toBrowserAction(map, state, move, calibration)).toMatchObject({
      kind: "drag", from: cellCenter(level, calibration, [1, 3]), to: cellCenter(level, calibration, [0, 3]),
    });
    const after = { ...validateSemanticAction(map, state, move)!, confidence: "observed" as const };
    const exit = { kind: "exit", pieceId: "b", gateId: "blue-out" } as const;
    expect(toBrowserAction(map, after, exit, calibration)).toMatchObject({
      kind: "drag", from: cellCenter(level, calibration, [1, 1]), to: cellCenter(level, calibration, [1, 6]),
    });
    expect(toBrowserAction(map, after, exit, {
      ...calibration, boardRect: { x: 0, y: 0, width: viewportCss.width, height: viewportCss.height },
    })).toBeNull();
  });

  it("uses an occupied cell rather than the empty middle of a concave part", () => {
    const map = parseGameMap({
      ...fixture(),
      levels: [{
        id: "wide", topology: { kind: "masked_grid", rows: 4, cols: 5, mask: Array(4).fill("11111") },
        gates: [{ id: "gate", outward: "right", boundaryCells: [[1, 4], [2, 4], [3, 4]], accepts: { all: [] } }],
        goal: { type: "all_pieces_exited" },
      }],
    });
    const cells: Cell[] = [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2]];
    const state = board(map, [{ id: "u", color: "amber", cells }]);
    const calibration = { observationId: state.observationId, viewportCss, boardRect: { x: 70, y: 40, width: 450, height: 280 } };
    const spec = toBrowserAction(map, state, { kind: "slide", pieceId: "u", direction: "down", distanceCells: 1 }, calibration);
    expect(spec?.kind).toBe("drag");
    if (spec?.kind === "drag") {
      expect(cells).toContainEqual(pointToCell(map.levels[0]!, calibration, spec.from));
      expect(pointToCell(map.levels[0]!, calibration, spec.from)).not.toEqual([1, 1]);
    }
  });
  it("projects an explicit merge control at the centroid of every shared seam", () => {
    const map = parseGameMap({
      ...fixture(), controls: { move: "drag", merge: "adjacent_edges_centroid" },
      rules: [...rules, { id: "join", type: "union_footprint", requires: ["same_color", "adjacent"], mode: "explicit" }],
      levels: [{
        id: "wide", topology: { kind: "masked_grid", rows: 4, cols: 5, mask: Array(4).fill("11111") },
        gates: [{ id: "gate", outward: "right", boundaryCells: [[1, 4], [2, 4]], accepts: { all: [] } }],
        goal: { type: "all_pieces_exited" },
      }],
    });
    const state = board(map, [
      { id:"a",color:"amber",cells:[[1,1],[1,2]] },
      { id:"b",color:"amber",cells:[[2,1],[2,2]] },
    ]);
    const calibration = { observationId:state.observationId,viewportCss,boardRect:{x:70,y:40,width:450,height:280} };
    const action = {kind:"merge",pieceId:"a",otherPieceId:"b"} as const;
    const at = (r:number,c:number) => cellCenter(map.levels[0]!,calibration,[r,c])!;
    const spec = toBrowserAction(map,state,action,calibration);
    expect(spec?.kind).toBe("tap");
    if (spec?.kind === "tap") {
      expect(spec.at.x).toBeCloseTo((at(1,1).x+at(1,2).x+at(2,1).x+at(2,2).x)/4);
      expect(spec.at.y).toBeCloseTo((at(1,1).y+at(1,2).y+at(2,1).y+at(2,2).y)/4);
    }
    expect(toBrowserAction(map,state,action,{...calibration,observationId:"stale"})).toBeNull();
  });
});
