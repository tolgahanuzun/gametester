import { ActionSpecSchema, type ActionSpec, type Point } from "../../contracts/action.js";
import { resolveSemanticActionGeometry } from "./engine.js";
import {
  CalibrationSchema,
  DIRECTION_DELTAS,
  type BoardState,
  type Calibration,
  type Cell,
  type GameMap,
  type LevelMap,
  type SemanticAction,
} from "./schema.js";

export interface ObservationGeometry {
  observationId: string;
  viewportCss: { width: number; height: number };
}

/** Fixed calibration only applies to the exact configured CSS viewport. */
export function resolveCalibration(level: LevelMap, geometry: ObservationGeometry): Calibration | null {
  const configured = level.calibration;
  if (!configured || configured.viewportCss.width !== geometry.viewportCss.width ||
      configured.viewportCss.height !== geometry.viewportCss.height) return null;
  const { width, height } = geometry.viewportCss;
  const rect = configured.boardRect;
  const result = CalibrationSchema.safeParse({
    ...geometry,
    boardRect: { x: rect.x * width, y: rect.y * height, width: rect.width * width, height: rect.height * height },
  });
  return result.success ? result.data : null;
}

/** Cell centers, including an exit step outside the board, are projected without clipping. */
export function cellCenter(level: LevelMap, calibration: Calibration, [row, col]: Cell): Point | null {
  const rect = calibration.boardRect;
  const viewport = calibration.viewportCss;
  const x = (rect.x + (col + 0.5) * rect.width / level.topology.cols) / viewport.width;
  const y = (rect.y + (row + 0.5) * rect.height / level.topology.rows) / viewport.height;
  return x >= 0 && x < 1 && y >= 0 && y < 1 ? { x, y } : null;
}

export function pointToCell(level: LevelMap, calibration: Calibration, point: Point): Cell | null {
  const rect = calibration.boardRect;
  const viewport = calibration.viewportCss;
  const x = point.x * viewport.width - rect.x;
  const y = point.y * viewport.height - rect.y;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
  const row = Math.floor(y * level.topology.rows / rect.height);
  const col = Math.floor(x * level.topology.cols / rect.width);
  return level.topology.mask[row]?.[col] === "1" ? [row, col] : null;
}

function sortedByCenter(cells: readonly Cell[]): Cell[] {
  const center = cells.reduce(
    ([r, c], [row, col]) => [r + row / cells.length, c + col / cells.length] as Cell,
    [0, 0] as Cell,
  );
  const distance = (cell: Cell) => (cell[0] - center[0]) ** 2 + (cell[1] - center[1]) ** 2;
  // Always select an actually occupied cell, never the center of the footprint's bounding box.
  return [...cells].sort((a, b) => distance(a) - distance(b) || a[0] - b[0] || a[1] - b[1]);
}

function toAction(spec: unknown): ActionSpec | null {
  const parsed = ActionSpecSchema.safeParse(spec);
  return parsed.success ? parsed.data : null;
}

function mergeTap(
  level: LevelMap, map: GameMap, calibration: Calibration,
  action: Extract<SemanticAction, { kind: "merge" }>, contacts: Array<[Cell, Cell]>,
): ActionSpec | null {
  const supplied = calibration.mergeControls?.find(({ pieceId, otherPieceId }) => (
    (pieceId === action.pieceId && otherPieceId === action.otherPieceId) ||
    (otherPieceId === action.pieceId && pieceId === action.otherPieceId)
  ));
  if (supplied) {
    // A position extracted from a frame must still lie inside its calibrated board.
    if (!pointToCell(level, calibration, supplied.at)) return null;
    return toAction({ kind: "tap", at: supplied.at });
  }
  // Some games expose an icon at the touching edge; others don't. Do not guess.
  const mode = map.controls.merge;
  if ((mode !== "adjacent_edge_midpoint" && mode !== "adjacent_edges_centroid") || !contacts.length) return null;
  const seams = mode === "adjacent_edge_midpoint" ? contacts.slice(0, 1) : contacts;
  let x = 0, y = 0;
  for (const [first, second] of seams) {
    const a = cellCenter(level, calibration, first);
    const b = cellCenter(level, calibration, second);
    if (!a || !b) return null;
    x += (a.x + b.x) / 2;
    y += (a.y + b.y) / 2;
  }
  return toAction({ kind: "tap", at: { x: x / seams.length, y: y / seams.length } });
}

/** A stale/missing calibration or unknown rule may not produce a browser action. */
export function toBrowserAction(
  map: GameMap, state: BoardState, action: SemanticAction, calibration: Calibration,
  options:{allowInferred?:boolean}={},
): ActionSpec | null {
  const checked = CalibrationSchema.safeParse(calibration);
  if (!checked.success || checked.data.observationId !== state.observationId ||
      (state.confidence !== "observed" && !(options.allowInferred && state.confidence==="inferred"))) return null;
  const level = map.levels.find(({ id }) => id === state.levelId);
  const resolved = resolveSemanticActionGeometry(map, state, action);
  if (!level || !resolved) return null;
  const { effect, piece, mergeContacts } = resolved;
  const cells = sortedByCenter(piece.cells);
  if (action.kind === "unlock") {
    const at = cellCenter(level, checked.data, cells[0]!);
    return at ? toAction({ kind: "tap", at }) : null;
  }
  if (action.kind === "merge") return mergeContacts ? mergeTap(level, map, checked.data, action, mergeContacts) : null;
  const direction = action.kind === "slide" ? action.direction : resolved.gate?.outward;
  const distance = effect.distanceCells;
  if (!direction || distance === undefined) return null;
  const [dr, dc] = DIRECTION_DELTAS[direction];
  if (action.kind === "exit") {
    // Trailing cells reach just beyond the opening on full exit, unlike a leading handle.
    cells.sort((a, b) => (a[0] - b[0]) * dr + (a[1] - b[1]) * dc);
  }
  for (const cell of cells) {
    const from = cellCenter(level, checked.data, cell);
    const to = cellCenter(level, checked.data, [cell[0] + dr * distance, cell[1] + dc * distance]);
    if (from && to) return toAction({ kind: "drag", from, to, durationMs: Math.min(700, 260 + distance * 55) });
  }
  return null;
}
