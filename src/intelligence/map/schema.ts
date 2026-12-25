import { z } from "zod";
import { PointSchema } from "../../contracts/action.js";
import { InvalidInputError } from "../../contracts/errors.js";

const IdentifierSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const ObservationIdSchema = z.string().min(1).max(160);
const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const GridDimensionSchema = z.number().int().min(1).max(256);
const IndexSchema = z.number().int().min(0).max(255);
const CounterSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const CssSizeSchema = z.object({
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
}).strict();

export const DirectionSchema = z.enum(["up", "down", "left", "right"]);
export type Direction = z.infer<typeof DirectionSchema>;
export const CellSchema = z.tuple([IndexSchema, IndexSchema]);
export type Cell = z.infer<typeof CellSchema>;
export const DIRECTION_DELTAS: Record<Direction, Cell> = {
  up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1],
};

export function cellKey([row, col]: Cell): string {
  return `${row}:${col}`;
}

export function adjacent(a: Cell, b: Cell): boolean {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) === 1;
}

export const ProvenanceSchema = z.object({
  kind: z.enum(["source_confirmed", "observed", "user_supplied", "hypothesis"]),
  ref: z.string().min(1).max(300),
}).strict();

const GatePredicateSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("color_eq"), value: IdentifierSchema }).strict(),
  z.object({ op: z.literal("shape_in"), values: z.array(IdentifierSchema).min(1).max(32) }).strict(),
  z.object({ op: z.literal("min_cells"), value: CounterSchema.min(1) }).strict(),
  z.object({ op: z.literal("max_cells"), value: CounterSchema.min(1) }).strict(),
  z.object({ op: z.literal("fits_opening") }).strict(),
  z.object({ op: z.literal("path_clear") }).strict(),
]);
export const GateSchema = z.object({
  id: IdentifierSchema,
  boundaryCells: z.array(CellSchema).min(1).max(256),
  outward: DirectionSchema,
  accepts: z.object({ all: z.array(GatePredicateSchema).max(8) }).strict(),
  provenance: ProvenanceSchema.optional(),
}).strict();
export type Gate = z.infer<typeof GateSchema>;

const MaskedGridSchema = z.object({
  kind: z.literal("masked_grid"),
  rows: GridDimensionSchema,
  cols: GridDimensionSchema,
  mask: z.array(z.string().regex(/^[01]+$/).max(256)).min(1).max(256),
  obstacles: z.array(CellSchema).max(65_536).default([]),
  /** If present, lists directed graph edges. If absent, adjacent playable cells connect. */
  edges: z.array(z.object({ from: CellSchema, to: CellSchema }).strict()).max(262_144).optional(),
}).strict();
export type MaskedGrid = z.infer<typeof MaskedGridSchema>;

export function isPlayable(topology: MaskedGrid, [row, col]: Cell): boolean {
  return row >= 0 && col >= 0 && row < topology.rows && col < topology.cols && topology.mask[row]?.[col] === "1";
}

const NormalizedRectSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  width: z.number().finite().positive().max(1),
  height: z.number().finite().positive().max(1),
}).strict().refine((rect) => rect.x + rect.width <= 1 && rect.y + rect.height <= 1, {
  message: "Normalized board rectangle must fit the viewport",
});
const CssRectSchema = z.object({
  x: z.number().finite().nonnegative(),
  y: z.number().finite().nonnegative(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
}).strict();
export type CssRect = z.infer<typeof CssRectSchema>;

const MergeControlSchema = z.object({
  pieceId: IdentifierSchema,
  otherPieceId: IdentifierSchema,
  at: PointSchema,
}).strict().refine((control) => control.pieceId !== control.otherPieceId, {
  message: "Merge control must identify two distinct pieces",
});

export const CalibrationSchema = z.object({
  observationId: ObservationIdSchema,
  viewportCss: CssSizeSchema,
  boardRect: CssRectSchema,
  mergeControls: z.array(MergeControlSchema).max(512).optional(),
}).strict().refine(({ viewportCss, boardRect }) => (
  boardRect.x + boardRect.width <= viewportCss.width && boardRect.y + boardRect.height <= viewportCss.height
), { message: "CSS board rectangle must fit the viewport" });
export type Calibration = z.infer<typeof CalibrationSchema>;

const LevelMapSchema = z.object({
  id: IdentifierSchema,
  topology: MaskedGridSchema,
  gates: z.array(GateSchema).min(1).max(1024),
  goal: z.object({ type: z.literal("all_pieces_exited") }).strict(),
  timer: z.object({ mode: z.literal("real_time"), initialSeconds: z.number().finite().positive() }).strict().optional(),
  calibration: z.object({ viewportCss: CssSizeSchema, boardRect: NormalizedRectSchema }).strict().optional(),
  provenance: ProvenanceSchema.optional(),
}).strict();
export type LevelMap = z.infer<typeof LevelMapSchema>;

const RuleSchema = z.discriminatedUnion("type", [
  z.object({
    id: IdentifierSchema,
    type: z.literal("translation"),
    directions: z.array(DirectionSchema).min(1).max(4),
    blockedBy: z.array(z.enum(["board_void", "occupied", "solid"])).length(3),
    provenance: ProvenanceSchema.optional(),
  }).strict(),
  z.object({
    id: IdentifierSchema,
    type: z.literal("union_footprint"),
    requires: z.array(z.enum(["adjacent", "same_color"])).length(2),
    mode: z.literal("explicit"),
    provenance: ProvenanceSchema.optional(),
  }).strict(),
  z.object({
    id: IdentifierSchema,
    type: z.literal("ability"),
    requires: z.array(z.enum(["valid_locked_target", "resource_available"])).length(2),
    expectedEffect: z.literal("remove_lock"),
    provenance: ProvenanceSchema.optional(),
  }).strict(),
]);

function hasUnique<T>(items: readonly T[], id: (item: T) => string): boolean {
  return new Set(items.map(id)).size === items.length;
}

export function normalizedFootprint(cells: readonly Cell[]): string {
  if (!cells.length) return "";
  let minRow = Number.POSITIVE_INFINITY;
  let minCol = Number.POSITIVE_INFINITY;
  for (const [row, col] of cells) {
    minRow = Math.min(row, minRow);
    minCol = Math.min(col, minCol);
  }
  return cells.map(([r, c]) => [r - minRow, c - minCol] as Cell)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(cellKey).join(";");
}

export function connectedFootprint(cells: readonly Cell[]): boolean {
  if (!cells.length || !hasUnique(cells, cellKey)) return false;
  const unseen = new Set(cells.map(cellKey));
  const pending = [cells[0]!];
  unseen.delete(cellKey(cells[0]!));
  for (let i = 0; i < pending.length; i++) {
    const [r, c] = pending[i]!;
    for (const [dr, dc] of Object.values(DIRECTION_DELTAS)) {
      const next: Cell = [r + dr, c + dc];
      if (unseen.delete(cellKey(next))) pending.push(next);
    }
  }
  return unseen.size === 0;
}

const VisibleSelectorSchema = z.string().min(1).max(300).refine((selector) => (
  selector.trim() === selector && !/[<>\x00-\x1f]/.test(selector)
), { message: "Provide a non-empty bounded CSS selector without control characters" });

export const VisibleDomSchema = z.object({
  boardSelector: VisibleSelectorSchema,
  pieceSelector: VisibleSelectorSchema,
  cellSelector: VisibleSelectorSchema.optional(),
  levelSelector: VisibleSelectorSchema,
  palette: z.record(z.string().min(1).max(100), IdentifierSchema).refine(
    (palette) => Object.keys(palette).length >= 1 && Object.keys(palette).length <= 256,
    { message: "The visible color palette must have 1–256 entries" },
  ),
  completeSelector: VisibleSelectorSchema.optional(),
  failedSelector: VisibleSelectorSchema.optional(),
  nextLevelSelector: VisibleSelectorSchema.optional(),
  lockedSelector: VisibleSelectorSchema.optional(),
  pieceIdAttribute: z.string().max(100).regex(/^(id|data-[a-zA-Z][a-zA-Z0-9_.:-]+)$/).optional(),
}).strict();
export type VisibleDom = z.infer<typeof VisibleDomSchema>;

export const GameMapSchema = z.object({
  schemaVersion: z.literal("1.0"),
  gameId: IdentifierSchema,
  buildDigest: DigestSchema.nullable(),
  rulesetVersion: IdentifierSchema,
  controls: z.object({
    move: z.literal("drag"),
    merge: z.enum(["adjacent_control", "adjacent_edge_midpoint", "adjacent_edges_centroid"]).optional(),
    gateInspect: z.literal("tap").optional(),
  }).strict(),
  visualLexicon: z.array(z.object({
    id: IdentifierSchema,
    meaning: z.enum(["occupied_cell_count", "locked_until_condition", "merge_control", "gate_marker", "other"]),
    appearance: z.object({
      type: z.enum(["plain_number", "icon_plus_counter", "icon", "edge_marker", "other"]),
      label: z.string().max(120).optional(),
    }).strict(),
    provenance: ProvenanceSchema,
  }).strict()).max(256).default([]),
  shapePatterns: z.array(z.object({
    label: IdentifierSchema,
    cells: z.array(CellSchema).min(1).max(256),
  }).strict()).max(2048).default([]),
  visibleDom: VisibleDomSchema.optional(),
  checkpoint: z.object({
    localStorageKeys: z.array(z.string().min(1).max(128).refine(
      (key) => !/[\x00-\x1f]/.test(key) && !/^(?:__proto__|constructor|prototype)$/.test(key),
      { message: "Invalid local progress key" },
    )).max(32).refine((keys) => new Set(keys).size === keys.length, { message: "Duplicate progress key" }),
    clock: z.literal("reset-at-level-entry").optional(),
  }).strict().optional(),
  levels: z.array(LevelMapSchema).min(1).max(10_000),
  rules: z.array(RuleSchema).min(1).max(3),
}).strict().superRefine((map, ctx) => {
  const issue = (path: Array<string | number>, message: string) => {
    ctx.addIssue({ code: "custom", path, message });
  };
  if (!hasUnique(map.levels, (level) => level.id)) issue(["levels"], "Duplicate level id");
  if (!hasUnique(map.visualLexicon, (entry) => entry.id)) issue(["visualLexicon"], "Duplicate lexicon id");
  if (!hasUnique(map.rules, (rule) => rule.id) || !hasUnique(map.rules, (rule) => rule.type)) {
    issue(["rules"], "Duplicate rule id or type");
  }
  const translation = map.rules.find((rule) => rule.type === "translation");
  if (!translation || new Set(translation.blockedBy).size !== 3 || new Set(translation.directions).size !== translation.directions.length) {
    issue(["rules"], "A translation rule with unique directions and all collision checks is required");
  }
  const merge = map.rules.find((rule) => rule.type === "union_footprint");
  if (merge && (!map.controls.merge || new Set(merge.requires).size !== 2)) {
    issue(["rules"], "Explicit merge needs an allowed control, adjacency and same color");
  }
  const ability = map.rules.find((rule) => rule.type === "ability");
  if (ability && new Set(ability.requires).size !== 2) issue(["rules"], "Unlock requires a locked target and resource");
  const patterns = new Map<string, string>();
  map.shapePatterns.forEach(({ cells, label }, i) => {
    const key = normalizedFootprint(cells);
    const existing = patterns.get(key);
    if (!connectedFootprint(cells)) issue(["shapePatterns", i, "cells"], "Provide a connected unique footprint");
    if (existing !== undefined) issue(["shapePatterns", i], "Duplicate or conflicting shape pattern");
    patterns.set(key, label);
  });

  map.levels.forEach((level, li) => {
    const { topology } = level;
    const at = ["levels", li] as const;
    if (topology.mask.length !== topology.rows || topology.mask.some((line) => line.length !== topology.cols)) {
      issue([...at, "topology", "mask"], "Mask dimensions must match rows and cols");
    } else if (!topology.mask.some((line) => line.includes("1"))) {
      issue([...at, "topology", "mask"], "Mask must include a playable cell");
    }
    const obstacleKeys = new Set(topology.obstacles.map(cellKey));
    if (obstacleKeys.size !== topology.obstacles.length || topology.obstacles.some((cell) => !isPlayable(topology, cell))) {
      issue([...at, "topology", "obstacles"], "Duplicate or out-of-board obstacle");
    }
    const edges = topology.edges;
    if (edges && (
      !hasUnique(edges, (edge) => `${cellKey(edge.from)}>${cellKey(edge.to)}`) ||
      edges.some(({ from, to }) => !adjacent(from, to) || !isPlayable(topology, from) || !isPlayable(topology, to))
    )) issue([...at, "topology", "edges"], "Edges must be distinct, directed and between adjacent playable cells");

    if (!hasUnique(level.gates, (gate) => gate.id)) issue([...at, "gates"], "Duplicate gate id");
    const openingEdges = new Set<string>();
    level.gates.forEach((gate, gi) => {
      const gateAt = [...at, "gates", gi];
      const [dr, dc] = DIRECTION_DELTAS[gate.outward];
      const edgeAxis = dr !== 0 ? 0 : 1;
      const tangentAxis = dr !== 0 ? 1 : 0;
      const first = gate.boundaryCells[0]!;
      const span = [...new Set(gate.boundaryCells.map((p) => p[tangentAxis]))].sort((a, b) => a - b);
      const contiguous = span.length === gate.boundaryCells.length && span.every((v, i) => i === 0 || v === span[i - 1]! + 1);
      if (!contiguous || gate.boundaryCells.some((p) => p[edgeAxis] !== first[edgeAxis])) {
        issue([...gateAt, "boundaryCells"], "Opening must be straight, contiguous and unique");
      }
      for (const p of gate.boundaryCells) {
        const edge = `${cellKey(p)}>${gate.outward}`;
        if (!isPlayable(topology, p) || obstacleKeys.has(cellKey(p)) || isPlayable(topology, [p[0] + dr, p[1] + dc])) {
          issue([...gateAt, "boundaryCells"], "Opening must face outside the board from a playable non-obstacle cell");
        }
        if (openingEdges.has(edge)) issue([...gateAt, "boundaryCells"], "Gate openings overlap");
        openingEdges.add(edge);
      }
      const min = gate.accepts.all.find((p) => p.op === "min_cells");
      const max = gate.accepts.all.find((p) => p.op === "max_cells");
      if (!hasUnique(gate.accepts.all, (p) => p.op) || (min && max && min.value > max.value)) {
        issue([...gateAt, "accepts"], "Duplicate or contradictory gate predicates");
      }
      if (translation && !translation.directions.includes(gate.outward)) {
        issue([...gateAt, "outward"], "Gate outward direction must be allowed by the translation rule");
      }
    });
  });
});
export type GameMap = z.infer<typeof GameMapSchema>;

const PieceSchema = z.object({
  id: IdentifierSchema,
  cells: z.array(CellSchema).min(1).max(1024),
  color: IdentifierSchema,
  shape: IdentifierSchema.optional(),
  lock: z.object({ status: z.enum(["none", "locked", "unknown"]) }).strict(),
}).strict();
export type BoardPiece = z.infer<typeof PieceSchema>;

export const BoardStateSchema = z.object({
  stateId: IdentifierSchema,
  mapVersion: IdentifierSchema,
  levelId: IdentifierSchema,
  attempt: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  observationId: ObservationIdSchema,
  phase: z.enum(["playing", "complete", "failed", "unknown"]),
  confidence: z.enum(["observed", "inferred", "unknown"]),
  pieces: z.array(PieceSchema).max(1024),
  counters: z.object({ moves: CounterSchema.optional(), pieces: CounterSchema.optional() }).strict().default({}),
  clock: z.object({ remainingSeconds: z.number().finite().nonnegative(), source: z.literal("visible_hud") }).strict().optional(),
  abilities: z.object({
    unlock: z.object({
      available: z.boolean(),
      selected: z.boolean().optional(),
      validTargetCount: CounterSchema.optional(),
      remainingUses: CounterSchema.optional(),
    }).strict().optional(),
  }).strict().optional(),
  uncertainties: z.array(z.string().min(1).max(300)).max(100).default([]),
  calibration: CalibrationSchema.optional(),
}).strict();
export type BoardState = z.infer<typeof BoardStateSchema>;

export const SemanticActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("slide"), pieceId: IdentifierSchema, direction: DirectionSchema, distanceCells: GridDimensionSchema }).strict(),
  z.object({ kind: z.literal("merge"), pieceId: IdentifierSchema, otherPieceId: IdentifierSchema }).strict(),
  z.object({ kind: z.literal("exit"), pieceId: IdentifierSchema, gateId: IdentifierSchema }).strict(),
  z.object({ kind: z.literal("unlock"), pieceId: IdentifierSchema }).strict(),
]);
export type SemanticAction = z.infer<typeof SemanticActionSchema>;

function schemaError(label: string, error: z.ZodError): InvalidInputError {
  const first = error.issues[0];
  const location = first?.path.join(".");
  return new InvalidInputError(`${label}${location ? ` at ${location}` : ""}: ${first?.message ?? "invalid data"}`);
}

export function parseGameMap(value: unknown, options: { expectedBuildDigest?: string | null } = {}): GameMap {
  const result = GameMapSchema.safeParse(value);
  if (!result.success) throw schemaError("Invalid game map", result.error);
  if (options.expectedBuildDigest !== undefined && result.data.buildDigest !== options.expectedBuildDigest) {
    throw new InvalidInputError("Game map build digest does not match the selected build");
  }
  return result.data;
}

export function pieceShape(map: GameMap, cells: readonly Cell[]): string | undefined {
  const footprint = normalizedFootprint(cells);
  return map.shapePatterns.find((pattern) => normalizedFootprint(pattern.cells) === footprint)?.label;
}

export function parseBoardState(
  value: unknown, map: GameMap, options: { observationId?: string; levelId?: string; attempt?: number } = {},
): BoardState {
  const result = BoardStateSchema.safeParse(value);
  if (!result.success) throw schemaError("Invalid board state", result.error);
  const state = result.data;
  const level = map.levels.find((l) => l.id === state.levelId);
  if (state.mapVersion !== map.rulesetVersion || !level) throw new InvalidInputError("Board state does not match the mapped level or ruleset");
  if ((options.observationId !== undefined && state.observationId !== options.observationId) ||
      (options.levelId !== undefined && state.levelId !== options.levelId) ||
      (options.attempt !== undefined && state.attempt !== options.attempt) ||
      (state.calibration && state.calibration.observationId !== state.observationId)) {
    throw new InvalidInputError("Board state is not bound to the current observation, scene or attempt");
  }
  if (!hasUnique(state.pieces, (piece) => piece.id)) throw new InvalidInputError("Duplicate piece id");
  const occupied = new Set(level.topology.obstacles.map(cellKey));
  const shapes = new Map(map.shapePatterns.map(({ cells, label }) => [normalizedFootprint(cells), label]));
  for (const piece of state.pieces) {
    if (!connectedFootprint(piece.cells)) throw new InvalidInputError("Piece footprint must be connected and unique");
    for (const cell of piece.cells) {
      if (!isPlayable(level.topology, cell) || occupied.has(cellKey(cell))) {
        throw new InvalidInputError("Piece is outside the board or overlaps a piece or obstacle");
      }
      occupied.add(cellKey(cell));
    }
    const knownShape = shapes.size ? shapes.get(normalizedFootprint(piece.cells)) : undefined;
    if (knownShape && piece.shape && piece.shape !== knownShape) {
      throw new InvalidInputError("Observed piece shape conflicts with its mapped footprint");
    }
  }
  if (state.counters.pieces !== undefined && state.counters.pieces !== state.pieces.length) {
    throw new InvalidInputError("Visible and mapped piece counts disagree");
  }
  if ((state.phase === "playing" && state.pieces.length === 0) || (state.phase === "complete" && state.pieces.length !== 0)) {
    throw new InvalidInputError("Board phase conflicts with the number of pieces");
  }
  return state;
}
