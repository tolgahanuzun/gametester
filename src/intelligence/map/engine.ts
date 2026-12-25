import { createHash } from "node:crypto";
import {
  DIRECTION_DELTAS,
  SemanticActionSchema,
  adjacent,
  cellKey,
  isPlayable,
  normalizedFootprint,
  parseBoardState,
  type BoardPiece,
  type BoardState,
  type Cell,
  type Direction,
  type GameMap,
  type Gate,
  type LevelMap,
  type SemanticAction,
} from "./schema.js";

interface Geometry {
  level: LevelMap;
  directions: readonly Direction[];
  obstacles: ReadonlySet<string>;
  edges?: ReadonlySet<string>;
  merge: boolean;
  unlock: boolean;
  shapes: ReadonlyMap<string, string>;
}

interface Position {
  state: BoardState;
  occupied: ReadonlyMap<string, string>;
  pieces: ReadonlyMap<string, BoardPiece>;
}

export interface SemanticEffect {
  kind: "piece_moved" | "pieces_merged" | "piece_exited" | "lock_removed";
  pieceId: string;
  otherPieceId?: string;
  gateId?: string;
  distanceCells?: number;
}

interface Transition {
  action: SemanticAction;
  next: BoardState;
  effect: SemanticEffect;
}

type Stop = () => boolean;
const CONTINUE = () => false;

function geometryOf(map: GameMap, state: BoardState): Geometry | null {
  const level = map.levels.find((entry) => entry.id === state.levelId);
  if (!level || level.provenance?.kind === "hypothesis") return null;
  const translation = map.rules.find((rule) => rule.type === "translation");
  if (!translation || translation.provenance?.kind === "hypothesis") return null;
  return {
    level,
    directions: translation.directions,
    obstacles: new Set(level.topology.obstacles.map(cellKey)),
    edges: level.topology.edges && new Set(level.topology.edges.map(({ from, to }) => edgeKey(from, to))),
    merge: Boolean(map.controls.merge) && map.rules.some(
      (rule) => rule.type === "union_footprint" && rule.provenance?.kind !== "hypothesis",
    ),
    unlock: map.rules.some((rule) => rule.type === "ability" && rule.provenance?.kind !== "hypothesis"),
    shapes: new Map(map.shapePatterns.map((p) => [normalizedFootprint(p.cells), p.label])),
  };
}

function edgeKey(from: Cell, to: Cell): string {
  return `${cellKey(from)}>${cellKey(to)}`;
}

function positionOf(state: BoardState): Position {
  const occupied = new Map<string, string>();
  for (const piece of state.pieces) {
    for (const p of piece.cells) occupied.set(cellKey(p), piece.id);
  }
  return { state, occupied, pieces: new Map(state.pieces.map((piece) => [piece.id, piece])) };
}

function translated(cell: Cell, d: Direction, amount = 1): Cell {
  const [dr, dc] = DIRECTION_DELTAS[d];
  return [cell[0] + dr * amount, cell[1] + dc * amount];
}

function canEnter(position: Position, geometry: Geometry, piece: BoardPiece, from: Cell, to: Cell): boolean {
  const key = cellKey(to);
  const owner = position.occupied.get(key);
  return !geometry.obstacles.has(key) && (!owner || owner === piece.id) &&
    (!geometry.edges || geometry.edges.has(edgeKey(from, to)));
}

function canSlideStep(
  position: Position, geometry: Geometry, piece: BoardPiece, direction: Direction, step: number,
): boolean {
  for (const cell of piece.cells) {
    const from = translated(cell, direction, step - 1);
    const to = translated(from, direction);
    if (!isPlayable(geometry.level.topology, to) || !canEnter(position, geometry, piece, from, to)) return false;
  }
  return true;
}

function gateAccepts(geometry: Geometry, piece: BoardPiece, gate: Gate): boolean {
  if (gate.provenance?.kind === "hypothesis" || !geometry.directions.includes(gate.outward)) return false;
  return gate.accepts.all.every((predicate) => {
    switch (predicate.op) {
      case "color_eq": return piece.color === predicate.value;
      case "shape_in": {
        const shape = piece.shape ?? geometry.shapes.get(normalizedFootprint(piece.cells));
        return shape !== undefined && predicate.values.includes(shape);
      }
      case "min_cells": return piece.cells.length >= predicate.value;
      case "max_cells": return piece.cells.length <= predicate.value;
      // Aperture and path are always checked geometrically below.
      case "fits_opening":
      case "path_clear": return true;
    }
  });
}

function exitDistance(
  geometry: Geometry, position: Position, piece: BoardPiece, gate: Gate, stop: Stop,
): number | null {
  if (piece.lock.status !== "none" || !gateAccepts(geometry, piece, gate)) return null;
  const opening = new Set(gate.boundaryCells.map(cellKey));
  const { topology } = geometry.level;
  const max = gate.outward === "up" || gate.outward === "down" ? topology.rows : topology.cols;
  for (let step = 1; step <= max; step++) {
    if (stop()) return null;
    let outside = 0;
    for (const cell of piece.cells) {
      const from = translated(cell, gate.outward, step - 1);
      const to = translated(from, gate.outward);
      const fromInside = isPlayable(topology, from);
      const toInside = isPlayable(topology, to);
      if (toInside) {
        if (!fromInside || !canEnter(position, geometry, piece, from, to)) return null;
      } else {
        if (fromInside && !opening.has(cellKey(from))) return null;
        outside++;
      }
    }
    if (outside === piece.cells.length) return step;
  }
  return null;
}

function connectedContact(geometry: Geometry, first: Cell, second: Cell): boolean {
  return adjacent(first, second) && (
    !geometry.edges || geometry.edges.has(edgeKey(first, second)) || geometry.edges.has(edgeKey(second, first))
  );
}

function mergePairs(geometry: Geometry, a: BoardPiece, b: BoardPiece, firstOnly = false): Array<[Cell, Cell]> {
  if (!geometry.merge || a.id === b.id || a.color !== b.color || a.lock.status !== "none" || b.lock.status !== "none") return [];
  const targets = new Set(b.cells.map(cellKey));
  const contacts: Array<[Cell, Cell]> = [];
  for (const first of a.cells) {
    for (const [dr, dc] of Object.values(DIRECTION_DELTAS)) {
      const second: Cell = [first[0] + dr, first[1] + dc];
      if (targets.has(cellKey(second)) && connectedContact(geometry, first, second)) {
        contacts.push([first, second]);
        if (firstOnly) return contacts;
      }
    }
  }
  return contacts;
}

function mergePair(geometry: Geometry, a: BoardPiece, b: BoardPiece): [Cell, Cell] | null {
  return mergePairs(geometry, a, b, true)[0] ?? null;
}

function canUnlock(geometry: Geometry, state: BoardState, piece: BoardPiece): boolean {
  const tool = state.abilities?.unlock;
  // This is the target tap, not an attempt to guess the tool's button location.
  return geometry.unlock && piece.lock.status === "locked" && tool?.available === true &&
    tool.selected === true && (tool.remainingUses ?? 0) > 0 && (tool.validTargetCount ?? 0) > 0;
}

function actionable(state: BoardState): boolean {
  return state.phase === "playing" && state.confidence !== "unknown" && state.uncertainties.length === 0 &&
    (state.clock?.remainingSeconds ?? 1) > 0;
}

function effectOf(
  position: Position, geometry: Geometry, action: SemanticAction, stop: Stop,
): SemanticEffect | null {
  const piece = position.pieces.get(action.pieceId);
  if (!piece || (piece.lock.status !== "none" && action.kind !== "unlock")) return null;
  switch (action.kind) {
    case "slide":
      if (!geometry.directions.includes(action.direction)) return null;
      for (let step = 1; step <= action.distanceCells; step++) {
        if (stop() || !canSlideStep(position, geometry, piece, action.direction, step)) return null;
      }
      return { kind: "piece_moved", pieceId: piece.id, distanceCells: action.distanceCells };
    case "merge": {
      const other = position.pieces.get(action.otherPieceId);
      if (!other || !mergePair(geometry, piece, other)) return null;
      if (piece.cells.length + other.cells.length > 1024) return null;
      return { kind: "pieces_merged", pieceId: piece.id, otherPieceId: other.id };
    }
    case "exit": {
      const gate = geometry.level.gates.find((candidate) => candidate.id === action.gateId);
      const distance = gate ? exitDistance(geometry, position, piece, gate, stop) : null;
      if (distance === null) return null;
      return { kind: "piece_exited", pieceId: piece.id, gateId: action.gateId, distanceCells: distance };
    }
    case "unlock":
      return canUnlock(geometry, position.state, piece) ? { kind: "lock_removed", pieceId: piece.id } : null;
  }
}

function isSemanticAction(action: unknown): action is SemanticAction {
  return SemanticActionSchema.safeParse(action).success;
}

function makePrediction(position: Position, geometry: Geometry, action: SemanticAction): BoardState {
  const piece = position.pieces.get(action.pieceId)!;
  let pieces = position.state.pieces;
  let abilities = position.state.abilities;
  switch (action.kind) {
    case "slide":
      pieces = pieces.map((p) => p.id === piece.id
        ? { ...p, cells: p.cells.map((c) => translated(c, action.direction, action.distanceCells)) }
        : p);
      break;
    case "merge": {
      const other = position.pieces.get(action.otherPieceId)!;
      const cells = [...piece.cells, ...other.cells];
      const shape = geometry.shapes.get(normalizedFootprint(cells));
      const { shape: _priorShape, ...source } = piece;
      pieces = pieces.filter((p) => p.id !== other.id).map((p) => p.id === piece.id ? {
        ...source,
        cells,
        ...(shape === undefined ? {} : { shape }),
      } : p);
      break;
    }
    case "exit":
      pieces = pieces.filter((p) => p.id !== piece.id);
      break;
    case "unlock": {
      const unlock = abilities!.unlock!;
      abilities = { ...abilities, unlock: {
        available: unlock.remainingUses! > 1,
        selected: false,
        validTargetCount: unlock.validTargetCount! - 1,
        remainingUses: unlock.remainingUses! - 1,
      } };
      pieces = pieces.map((p) => p.id === piece.id ? { ...p, lock: { status: "none" } } : p);
      break;
    }
  }
  // Predicted frames never inherit CSS calibration or the observed clock/move count.
  const { calibration: _calibration, clock: _clock, ...base } = position.state;
  return {
    ...base,
    stateId: `pred-${createHash("sha256").update(position.state.stateId).update(JSON.stringify(action)).digest("hex").slice(0, 20)}`,
    confidence: "inferred",
    phase: pieces.length === 0 ? "complete" : "playing",
    pieces,
    counters: { pieces: pieces.length },
    abilities,
  };
}

function validatePosition(map: GameMap, state: BoardState): { geometry: Geometry; position: Position } | null {
  try {
    const checked = parseBoardState(state, map);
    const geometry = geometryOf(map, checked);
    return geometry ? { geometry, position: positionOf(checked) } : null;
  } catch {
    return null;
  }
}

/** Predict the outcome of exactly one allowed action. This is not observed success. */
export function validateSemanticAction(map: GameMap, state: BoardState, action: SemanticAction): BoardState | null {
  if (!isSemanticAction(action)) return null;
  const validated = validatePosition(map, state);
  if (!validated || !actionable(validated.position.state)) return null;
  const { geometry, position } = validated;
  return effectOf(position, geometry, action, CONTINUE) ? makePrediction(position, geometry, action) : null;
}

export interface SemanticActionGeometry {
  piece: BoardPiece;
  effect: SemanticEffect;
  gate?: Gate;
  mergeContact?: [Cell, Cell];
  mergeContacts?: Array<[Cell, Cell]>;
}

/** Revalidate the one action against the current observation, for browser projection. */
export function resolveSemanticActionGeometry(
  map: GameMap, state: BoardState, action: SemanticAction,
): SemanticActionGeometry | null {
  if (!isSemanticAction(action)) return null;
  const validated = validatePosition(map, state);
  if (!validated || !actionable(validated.position.state)) return null;
  const { geometry, position } = validated;
  const effect = effectOf(position, geometry, action, CONTINUE);
  const piece = position.pieces.get(action.pieceId);
  if (!effect || !piece) return null;
  if (action.kind === "exit") {
    return { piece, effect, gate: geometry.level.gates.find((g) => g.id === action.gateId) };
  }
  if (action.kind === "merge") {
    const contacts = mergePairs(geometry, piece, position.pieces.get(action.otherPieceId)!);
    if (!contacts.length) return null;
    return { piece, effect, mergeContact: contacts[0], mergeContacts: contacts };
  }
  return { piece, effect };
}

export interface LegalExit {
  pieceId: string;
  gateId: string;
  gateColor: string;
}

function exitsOf(position: Position, geometry: Geometry, stop: Stop): LegalExit[] {
  const exits: LegalExit[] = [];
  if (!actionable(position.state)) return exits;
  for (const piece of position.state.pieces) {
    for (const gate of geometry.level.gates) {
      if (stop()) return exits;
      if (exitDistance(geometry, position, piece, gate, stop) === null) continue;
      const color = gate.accepts.all.find((predicate) => predicate.op === "color_eq")?.value;
      exits.push({ pieceId: piece.id, gateId: gate.id, gateColor: color ?? piece.color });
    }
  }
  return exits;
}

export function listLegalExits(map: GameMap, state: BoardState): LegalExit[] {
  const validated = validatePosition(map, state);
  return validated ? exitsOf(validated.position, validated.geometry, CONTINUE) : [];
}

interface RatedAction { action: SemanticAction; effect: SemanticEffect }

function actionsOf(position: Position, geometry: Geometry, stop: Stop): RatedAction[] {
  const result: RatedAction[] = [];
  if (!actionable(position.state)) return result;
  const pieces = position.state.pieces;
  for (let i = 0; i < pieces.length; i++) {
    if (stop()) return result;
    const piece = pieces[i]!;
    if (piece.lock.status !== "none") {
      if (canUnlock(geometry, position.state, piece)) result.push({
        action: { kind: "unlock", pieceId: piece.id },
        effect: { kind: "lock_removed", pieceId: piece.id },
      });
      continue;
    }
    for (const gate of geometry.level.gates) {
      if (stop()) return result;
      const distance = exitDistance(geometry, position, piece, gate, stop);
      if (distance !== null) result.push({
        action: { kind: "exit", pieceId: piece.id, gateId: gate.id },
        effect: { kind: "piece_exited", pieceId: piece.id, gateId: gate.id, distanceCells: distance },
      });
    }
    if (geometry.merge) {
      for (const other of pieces.slice(i + 1)) {
        if (stop()) return result;
        if (piece.cells.length + other.cells.length <= 1024 && mergePair(geometry, piece, other)) result.push({
          action: { kind: "merge", pieceId: piece.id, otherPieceId: other.id },
          effect: { kind: "pieces_merged", pieceId: piece.id, otherPieceId: other.id },
        });
      }
    }
    for (const direction of geometry.directions) {
      const { topology } = geometry.level;
      const max = direction === "up" || direction === "down" ? topology.rows : topology.cols;
      for (let step = 1; step < max; step++) {
        if (stop()) return result;
        if (!canSlideStep(position, geometry, piece, direction, step)) break;
        result.push({
          action: { kind: "slide", pieceId: piece.id, direction, distanceCells: step },
          effect: { kind: "piece_moved", pieceId: piece.id, distanceCells: step },
        });
      }
    }
  }
  return result;
}

export function listLegalActions(map: GameMap, state: BoardState): SemanticAction[] {
  const validated = validatePosition(map, state);
  return validated ? actionsOf(validated.position, validated.geometry, CONTINUE).map(({ action }) => action) : [];
}

function footprintKey(cells: readonly Cell[]): string {
  if (cells.length === 1) return `${cells[0]![0]},${cells[0]![1]}`;
  return [...cells].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(cellKey).join(";");
}

function boardProjection(state: BoardState, includeIds: boolean): string {
  const parts = new Array<string>(state.pieces.length);
  for (let i = 0; i < state.pieces.length; i++) {
    const p = state.pieces[i]!;
    parts[i] = includeIds
      ? `${p.id}:${p.shape ?? ""}:${p.color}:${p.lock.status}:${footprintKey(p.cells)}`
      : `${p.color}:${p.lock.status}:${footprintKey(p.cells)}`;
  }
  parts.sort();
  return parts.join("|");
}

/** Stable board comparison ignores timers, fresh observation IDs and advisory-only inferred labels. */
export function matchesPredictedBoard(expected: BoardState, observed: BoardState): boolean {
  return observed.confidence === "observed" && observed.uncertainties.length === 0 &&
    expected.observationId !== observed.observationId && expected.mapVersion === observed.mapVersion && expected.levelId === observed.levelId &&
    expected.attempt === observed.attempt && expected.phase === observed.phase &&
    boardProjection(expected, false) === boardProjection(observed, false);
}

export interface BoardPlanStep {
  action: SemanticAction;
  effect: SemanticEffect;
  reason: string;
  expected: BoardState;
}
export interface BoardPlanCandidate {
  actions: SemanticAction[];
  steps: BoardPlanStep[];
  reason: string;
  expected: BoardState;
  /** This is only a model of the rules; a real browser verifier decides success. */
  completeInSimulation: boolean;
}
export interface BoardPlan {
  status: "route_found" | "partial" | "blocked" | "unknown";
  basedOn: { stateId: string; observationId: string; levelId: string; attempt: number };
  candidates: BoardPlanCandidate[];
  exploredStates: number;
  stopReason: "route_found" | "time_budget" | "state_budget" | "search_exhausted" | "unknown_state";
}

export interface PlanBoardOptions {
  strategy?: "safe" | "creative";
  maxStates?: number;
  maxMillis?: number;
  /** Scores only already allowed transitions; cannot make a move legal. */
  scoreAction?: (action: SemanticAction, state: BoardState, expected: BoardState) => number;
  /** Optional hard-prune predicate for transitions known to lead to dead ends. */
  isBlockedTransition?: (state: BoardState, action: SemanticAction) => boolean;
}

interface Node { state: BoardState; parent: Node | null; transition?: Transition; depth: number; cost: number; priority: number; order: number }

class Frontier {
  readonly entries: Node[] = [];
  private before(a: Node, b: Node): boolean {
    return a.priority < b.priority || (a.priority === b.priority && a.order < b.order);
  }

  push(node: Node): void {
    let i = this.entries.length;
    this.entries.push(node);
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!this.before(node, this.entries[parent]!)) break;
      this.entries[i] = this.entries[parent]!;
      i = parent;
    }
    this.entries[i] = node;
  }

  pop(): Node | undefined {
    const head = this.entries[0];
    const tail = this.entries.pop();
    if (!head || !tail || !this.entries.length) return head;
    let i = 0;
    while (i * 2 + 1 < this.entries.length) {
      let child = i * 2 + 1;
      if (this.entries[child + 1] && this.before(this.entries[child + 1]!, this.entries[child]!)) child++;
      if (!this.before(this.entries[child]!, tail)) break;
      this.entries[i] = this.entries[child]!;
      i = child;
    }
    this.entries[i] = tail;
    return head;
  }
}

function orderBoardActions(actions: RatedAction[], strategy: "safe" | "creative"): RatedAction[] {
  const safeness = { exit: 0, slide: 1, merge: 2, unlock: 3 };
  const creativity = { merge: 0, slide: 1, exit: 2, unlock: 3 };
  const rank = strategy === "safe" ? safeness : creativity;
  return actions.sort((a, b) => {
    const primary = rank[a.action.kind] - rank[b.action.kind];
    if (primary !== 0) return primary;
    if (a.action.kind === "slide" && b.action.kind === "slide") {
      return strategy === "safe"
        ? a.action.distanceCells - b.action.distanceCells
        : b.action.distanceCells - a.action.distanceCells;
    }
    return 0;
  });
}

function transitionReason(geometry: Geometry, before: BoardState, transition: Transition, stop: Stop): string {
  const action = transition.action;
  const piece = before.pieces.find((p) => p.id === action.pieceId)!;
  const label = `${piece.color} piece ${piece.id}`;
  switch (action.kind) {
    case "exit": return `Exit ${label} through compatible gate ${action.gateId}; projected opening and path are clear.`;
    case "merge": return `Merge adjacent same-color pieces ${piece.id} and ${action.otherPieceId}; combine their occupied cells.`;
    case "unlock": return `Use the already-selected unlock tool on ${label}, a known locked target.`;
    case "slide": {
      const base = `Slide ${label} ${action.direction} by ${action.distanceCells} cell(s).`;
      if (stop()) return base;
      const previous = new Set(exitsOf(positionOf(before), geometry, stop).map((e) => `${e.pieceId}:${e.gateId}`));
      const opened = exitsOf(positionOf(transition.next), geometry, stop)
        .find((e) => e.pieceId !== piece.id && !previous.has(`${e.pieceId}:${e.gateId}`));
      return opened ? `${base} This opens the path for ${opened.gateColor} piece ${opened.pieceId} to gate ${opened.gateId}.` : base;
    }
  }
}

function toCandidate(geometry: Geometry, node: Node, stop: Stop): BoardPlanCandidate {
  const steps: BoardPlanStep[] = [];
  for (let current: Node | null = node; current?.parent && current.transition; current = current.parent) {
    steps.push({
      action: current.transition.action,
      effect: current.transition.effect,
      expected: current.state,
      reason: "",
    });
  }
  steps.reverse();
  let before = node.state;
  for (let n: Node | null = node; n?.parent; n = n.parent) before = n.parent.state;
  for (const step of steps) {
    step.reason = transitionReason(geometry, before, { action: step.action, effect: step.effect, next: step.expected }, stop);
    before = step.expected;
  }
  return {
    actions: steps.map(({ action }) => action),
    steps,
    reason: steps.map(({ reason }) => reason).join(" "),
    expected: node.state,
    completeInSimulation: node.state.phase === "complete",
  };
}

function remainingCells(state: BoardState): number {
  let total = 0;
  for (const piece of state.pieces) total += piece.cells.length;
  return total;
}

function formatShapeId(shapeId: string, cellCountHint?: number): string {
  const m = /^shape-((?:\d+-\d+_?)+)$/.exec(shapeId);
  if (!m) return shapeId;
  const pts = m[1]!.split("_").filter(Boolean).map((pair) => {
    const [r, c] = pair.split("-").map(Number);
    return [r ?? 0, c ?? 0] as const;
  });
  if (!pts.length) return shapeId;
  const maxR = Math.max(...pts.map((p) => p[0])) + 1;
  const maxC = Math.max(...pts.map((p) => p[1])) + 1;
  const count = cellCountHint ?? pts.length;
  if (maxR === maxC && maxR * maxC === count) return `${maxR}x${maxC} square (${count} cells)`;
  if (maxR === 1) return `1x${maxC} horizontal line (${count} cells)`;
  if (maxC === 1) return `${maxR}x1 vertical line (${count} cells)`;
  return `${maxR}x${maxC} shape (${count} cells, coords ${pts.map(([r, c]) => `${r},${c}`).join(" ")})`;
}

function gateOpeningSpan(gate: Gate): number {
  const axis = gate.outward === "up" || gate.outward === "down" ? 1 : 0;
  return new Set(gate.boundaryCells.map((cell) => cell[axis])).size;
}

function pieceSpanForGate(cells: readonly Cell[], gate: Gate): number {
  const axis = gate.outward === "up" || gate.outward === "down" ? 1 : 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const cell of cells) {
    if (cell[axis] < min) min = cell[axis];
    if (cell[axis] > max) max = cell[axis];
  }
  return max >= min ? max - min + 1 : 0;
}

/** Concise human-readable gate shape/size/aperture constraints for LLM & planner advisories. */
export function describeGateRequirements(level: LevelMap): string[] {
  const hints: string[] = [];
  for (const gate of level.gates) {
    if (gate.provenance?.kind === "hypothesis") continue;
    const color = gate.accepts.all.find((p) => p.op === "color_eq")?.value;
    if (!color) continue;
    const shapePred = gate.accepts.all.find((p) => p.op === "shape_in");
    const minPred = gate.accepts.all.find((p) => p.op === "min_cells");
    const maxPred = gate.accepts.all.find((p) => p.op === "max_cells");
    const fitsOpening = gate.accepts.all.some((p) => p.op === "fits_opening");
    const parts: string[] = [];
    if (shapePred && shapePred.op === "shape_in" && shapePred.values.length) {
      parts.push(`exact shape ${shapePred.values.map((v) => formatShapeId(v)).join(" or ")}`);
    }
    if (minPred && minPred.op === "min_cells") parts.push(`at least ${minPred.value} cells`);
    if (maxPred && maxPred.op === "max_cells") parts.push(`at most ${maxPred.value} cells`);
    if (fitsOpening && gate.boundaryCells.length > 0) {
      const span = gateOpeningSpan(gate);
      const dim = gate.outward === "up" || gate.outward === "down" ? "width" : "height";
      parts.push(`max ${dim} ${span} cell(s) to fit the opening`);
    }
    if (!parts.length) continue;
    hints.push(
      `GATE RULE (${level.id}/${gate.id}, ${color}): requires ${parts.join(", ")}. ` +
      `Do NOT merge ${color} pieces into any incompatible shape/size/width — align pieces first before merging.`,
    );
  }
  return hints;
}

/** True when a merge creates a piece that can never fit/pass any compatible gate (wrong shape, too big, or wider/taller than opening). */
function isDeadEndMerge(geometry: Geometry, action: SemanticAction, next: BoardState): boolean {
  if (action.kind !== "merge") return false;
  const merged = next.pieces.find((p) => p.id === action.pieceId);
  if (!merged) return false;
  const sameColorRemaining = next.pieces.filter((p) => p.color === merged.color).length;
  const colorGates = geometry.level.gates.filter((g) => {
    if (g.provenance?.kind === "hypothesis") return false;
    const colorPred = g.accepts.all.find((p) => p.op === "color_eq");
    return !colorPred || colorPred.value === merged.color;
  });
  if (!colorGates.length) return false;
  const exceedsMax = colorGates.every((g) => {
    const maxPred = g.accepts.all.find((p) => p.op === "max_cells");
    return maxPred && maxPred.op === "max_cells" && merged.cells.length > maxPred.value;
  });
  if (exceedsMax) return true;
  const exceedsOpening = colorGates.every((g) => {
    if (!g.accepts.all.some((p) => p.op === "fits_opening") || !g.boundaryCells.length) return false;
    return pieceSpanForGate(merged.cells, g) > gateOpeningSpan(g);
  });
  if (exceedsOpening) return true;
  if (sameColorRemaining === 1) {
    return !colorGates.some((g) => gateAccepts(geometry, merged, g));
  }
  return false;
}

function searchKey(state: BoardState): string {
  return `${boardProjection(state, true)}|${state.abilities?.unlock?.remainingUses ?? ""}:${state.abilities?.unlock?.selected ?? ""}`;
}

function numberWithin(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) && value! >= 1 ? Math.min(max, Math.floor(value!)) : fallback;
}

/** Search the declared grid mechanics; report only simulated routes and bounded legal progress. */
export function planBoard(map: GameMap, state: BoardState, options: PlanBoardOptions = {}): BoardPlan {
  const basedOn = { stateId: state.stateId, observationId: state.observationId, levelId: state.levelId, attempt: state.attempt };
  const validated = validatePosition(map, state);
  if (!validated || !actionable(validated.position.state)) {
    return { status: "unknown", basedOn, candidates: [], exploredStates: 0, stopReason: "unknown_state" };
  }
  const { geometry, position } = validated;
  const strategy = options.strategy ?? "safe";
  const searchMillis = numberWithin(options.maxMillis, 800, 2_000);
  const deadline = performance.now() + searchMillis;
  const maxStates = numberWithin(options.maxStates, 25_000, 50_000);
  const expired = () => performance.now() >= deadline;
  const queue = new Frontier();
  const root: Node = { state: position.state, parent: null, depth: 0, cost: 0, priority: 0, order: 0 };
  queue.push(root);
  const seen = new Map<string, number>([[searchKey(root.state), 0]]);
  let interim: Node | undefined;
  let winner: Node | undefined;
  let exploredStates = 0;
  let order = 0;
  const fallback: Node[] = [];
  while (exploredStates < maxStates && !expired()) {
    const node = queue.pop();
    if (!node) break;
    if ((seen.get(searchKey(node.state)) ?? Number.POSITIVE_INFINITY) < node.cost) continue;
    exploredStates++;
    if (node.state.phase === "complete") {
      winner = node;
      break;
    }
    const pos = node === root ? position : positionOf(node.state);
    const actions = orderBoardActions(actionsOf(pos, geometry, expired), strategy);
    for (const entry of actions) {
      if (expired() || seen.size >= maxStates) break;
      const { action, effect } = entry;
      if (options.isBlockedTransition?.(node.state, action)) continue;
      const next = makePrediction(pos, geometry, action);
      const key = searchKey(next);
      const rawScore = options.scoreAction?.(action, node.state, next) ?? 0;
      const skillBonus = Number.isFinite(rawScore) ? Math.max(-0.2, Math.min(0.2, rawScore)) : 0;
      const deadEndMerge = strategy === "safe" && isDeadEndMerge(geometry, action, next);
      // In safe strategy, never emit or explore a merge that is already provably
      // incompatible with every matching gate (wrong final shape, exceeds max_cells,
      // or wider/taller than the gate opening). Otherwise interim selection could
      // still prefer it simply because pieces.length decreased by 1.
      if (deadEndMerge) continue;
      const penalty = action.kind === "unlock"
        ? 0.75
        : action.kind === "merge" && strategy === "safe"
          ? 0.55
          : 0;
      const cost = node.cost + 1 + penalty - skillBonus;
      if ((seen.get(key) ?? Number.POSITIVE_INFINITY) <= cost) continue;
      seen.set(key, cost);
      const cellsLeft = remainingCells(next);
      const child: Node = {
        state: next,
        parent: node,
        transition: { action, effect, next },
        depth: node.depth + 1,
        cost,
        // In safe strategy, use a weighted exit-first A* heuristic so exiting
        // cells and reducing piece count strongly beat aimless sliding on larger
        // boards (7x8+ with 10+ pieces). Keep creative exploring merges.
        priority: strategy === "creative"
          ? cost + next.pieces.length * 1.3
          : cost + cellsLeft * 2.5 + next.pieces.length * 1.5,
        order: ++order,
      };
      if (node === root) fallback.push(child);
      const interimCells = interim ? remainingCells(interim.state) : Number.POSITIVE_INFINITY;
      if (!interim || cellsLeft < interimCells ||
        (cellsLeft === interimCells && child.state.pieces.length < interim.state.pieces.length) ||
        (cellsLeft === interimCells && child.state.pieces.length === interim.state.pieces.length && child.cost < interim.cost)) interim = child;
      if (child.state.phase === "complete") {
        winner = child;
        break;
      }
      queue.push(child);
    }
    if (winner) break;
  }
  const timedOut = expired();
  const explanationDeadline = performance.now() + Math.min(30, searchMillis * 0.2);
  const stopExplaining = () => performance.now() >= explanationDeadline;
  const ordered = [winner ?? interim, ...fallback.sort((a, b) => a.priority - b.priority || a.order - b.order)]
    .filter((n): n is Node => n !== undefined);
  const candidates: BoardPlanCandidate[] = [];
  const firstSteps = new Set<string>();
  for (const item of ordered) {
    let first = item;
    while (first.parent && first.parent !== root) first = first.parent;
    if (!first.transition) continue;
    const sig = JSON.stringify(first.transition.action);
    if (firstSteps.has(sig)) continue;
    firstSteps.add(sig);
    candidates.push(toCandidate(geometry, item, stopExplaining));
    if (candidates.length >= 3) break;
  }
  const unknownLock = position.state.pieces.some((piece) => piece.lock.status === "unknown");
  const stopReason = winner ? "route_found" : timedOut ? "time_budget" :
    (exploredStates >= maxStates || seen.size >= maxStates) ? "state_budget" :
      unknownLock && !candidates.length ? "unknown_state" : "search_exhausted";
  return {
    status: winner ? "route_found" : candidates.length ? "partial" :
      stopReason === "search_exhausted" ? "blocked" : "unknown",
    basedOn,
    candidates,
    exploredStates,
    stopReason,
  };
}
