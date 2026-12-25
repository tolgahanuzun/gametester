import { createHash } from "node:crypto";
import type {
  ActionExperience, ExperienceBoard, ExperienceIntent, KnowledgeLesson,
  KnowledgeSnapshot, LearningMode, LessonEvidence,
} from "./contracts.js";

type Piece = ExperienceBoard["pieces"][number];
type Exit = ExperienceBoard["legalExits"][number];
type Strategy = KnowledgeLesson["strategy"];

const exitKey = (exit: Exit): string => JSON.stringify([exit.pieceId, exit.gateId, exit.gateColor]);
const pieceAt = (board: ExperienceBoard, pieceId: string): Piece | undefined =>
  board.pieces.find((piece) => piece.id === pieceId);
const footprint = (cells: Piece["cells"]): string => JSON.stringify(cells.map(([r, c]) => `${r},${c}`).sort());

function samePiece(a: Piece, b: Piece, compareLock = true): boolean {
  return a.id === b.id && a.color === b.color && a.shape === b.shape &&
    (!compareLock || a.lock.status === b.lock.status) && footprint(a.cells) === footprint(b.cells);
}

function sameLayout(a: ExperienceBoard, b: ExperienceBoard): boolean {
  return a.levelId === b.levelId && a.pieces.length === b.pieces.length &&
    a.pieces.every((piece) => {
      const other = pieceAt(b, piece.id);
      return other !== undefined && samePiece(piece, other);
    }) && a.legalExits.length === b.legalExits.length &&
    a.legalExits.every((exit) => b.legalExits.some((other) => exitKey(other) === exitKey(exit)));
}

function hasCapturedTransition(record: ActionExperience): record is ActionExperience & { after: ExperienceBoard } {
  return record.provenance === "observed" && record.dispatched && record.after !== null &&
    record.before.observationId !== record.after.observationId && record.before.levelId === record.after.levelId;
}

function confirmsChange(record: ActionExperience): record is ActionExperience & { after: ExperienceBoard } {
  return hasCapturedTransition(record) && record.guard === "passed" && record.outcome === "observed_change";
}

function sameAttempt(a: ActionExperience, b: ActionExperience): boolean {
  return a.runId === b.runId && a.branchId === b.branchId && a.attempt === b.attempt &&
    a.mode === b.mode && a.before.levelId === b.before.levelId;
}

function explainedSlide(record: ActionExperience & {after:ExperienceBoard}): Piece | undefined {
  if (record.action.kind !== "slide") return undefined;
  const { action, before, after } = record;
  const part = pieceAt(before, action.pieceId);
  const moved = pieceAt(after, action.pieceId);
  if (!part || !moved || part.color !== moved.color || part.shape !== moved.shape ||
      part.lock.status !== moved.lock.status || before.pieces.length !== after.pieces.length) return undefined;
  const dr = action.direction === "up" ? -action.distanceCells : action.direction === "down" ? action.distanceCells : 0;
  const dc = action.direction === "left" ? -action.distanceCells : action.direction === "right" ? action.distanceCells : 0;
  if (footprint(part.cells.map(([r, c]) => [r + dr, c + dc])) !== footprint(moved.cells)) return undefined;
  // A blocker lesson needs an isolated causal change, not a concurrent merge or removal.
  if (!before.pieces.every((piece) => {
    const other = pieceAt(after, piece.id);
    return piece.id === action.pieceId || (other !== undefined && samePiece(piece, other));
  })) return undefined;
  return part;
}

function confirmsExit(record: ActionExperience, target: Exit): boolean {
  if (!confirmsChange(record) || record.action.kind !== "exit" ||
      record.action.pieceId !== target.pieceId || record.action.gateId !== target.gateId ||
      !record.before.legalExits.some((exit) => exitKey(exit) === exitKey(target))) return false;
  return !pieceAt(record.after, target.pieceId) &&
    record.after.pieces.length === record.before.pieces.length - 1 &&
    record.after.pieces.every((piece) => {
      const prior = pieceAt(record.before, piece.id);
      // A successful exit may also change another piece's lock / latch state.
      return prior !== undefined && samePiece(prior, piece, false);
    });
}

function evidence(record: ActionExperience & { after: ExperienceBoard }, claims: LessonEvidence["claims"]): LessonEvidence {
  return {
    runId: record.runId,
    branchId: record.branchId,
    actionId: record.actionId,
    levelId: record.before.levelId,
    attempt: record.attempt,
    beforeObservationId: record.before.observationId,
    afterObservationId: record.after.observationId,
    artifactRefs: [...new Set(record.artifactRefs ?? [])],
    claims,
  };
}

function statusOf(evidenceItems: LessonEvidence[]): KnowledgeLesson["status"] {
  if (evidenceItems.some((item) => item.claims === "contradicts")) return "contradicted";
  return evidenceItems.some((item) => item.claims === "supports") ? "observed_verified" : "candidate";
}

export function mergeLessons(previous: readonly KnowledgeLesson[], learned: readonly KnowledgeLesson[]): KnowledgeLesson[] {
  const byId = new Map(previous.map((lesson) => [lesson.id, lesson]));
  for (const lesson of learned) {
    const current = byId.get(lesson.id);
    if (!current) {
      byId.set(lesson.id, lesson);
      continue;
    }
    const items = new Map<string, LessonEvidence>();
    for (const item of [...current.evidence, ...lesson.evidence]) {
      items.set(JSON.stringify([item.runId, item.branchId, item.actionId, item.claims]), item);
    }
    const refs = [...items.values()];
    byId.set(lesson.id, { ...current, status: statusOf(refs), evidence: refs });
  }
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function proposal(mode: LearningMode, strategy: Strategy, refs: LessonEvidence[]): KnowledgeLesson {
  const id = createHash("sha256").update(JSON.stringify([mode, strategy])).digest("hex");
  return { id, mode, strategy, status: statusOf(refs), evidence: refs };
}

/**
 * Deterministic post-run extraction. An observed move only creates a candidate;
 * the subsequent independently observed outcome, on the same attempt, earns
 * promotion. Pixel change and model prose are never semantic evidence.
 */
export function extractLessons(records: readonly ActionExperience[]): KnowledgeLesson[] {
  const lessons: KnowledgeLesson[] = [];
  for (const [index, record] of records.entries()) {
    if (!hasCapturedTransition(record)) continue;
    if (record.action.kind === "unlock") {
      const target = pieceAt(record.before, record.action.pieceId);
      const after = pieceAt(record.after, record.action.pieceId);
      if (target?.lock.status === "none" && after && samePiece(target, after) &&
          record.observedRejection === "target_not_locked" && sameLayout(record.before, record.after)) {
        lessons.push(proposal(record.mode, { kind: "unlock_requires_lock" }, [evidence(record, "supports")]));
      }
      continue;
    }
    const blocker = confirmsChange(record) ? explainedSlide(record) : undefined;
    if (!blocker) continue;
    const priorExits = new Set(record.before.legalExits.map(exitKey));
    for (const target of record.after.legalExits) {
      if (target.pieceId === blocker.id || priorExits.has(exitKey(target))) continue;
      const piece = pieceAt(record.before, target.pieceId);
      if (!piece) continue;
      const strategy: Strategy = {
        kind: "clear_blocker", blockerColor: blocker.color, targetColor: piece.color, gateColor: target.gateColor,
      };
      const refs = [evidence(record, "candidate")];
      for (let n = index + 1; n < records.length; n++) {
        const next = records[n]!;
        if (!sameAttempt(record, next) || !sameLayout(record.after, next.before)) break;
        if (hasCapturedTransition(next) && next.action.kind === "exit" &&
            next.action.pieceId === target.pieceId && next.action.gateId === target.gateId) {
          if (confirmsExit(next, target)) {
            refs.push(evidence(next, "supports"));
            break;
          }
          if (next.observedRejection === "gate_rejected" && sameLayout(next.before, next.after)) {
            refs.push(evidence(next, "contradicts"));
            break;
          }
        }
        if (!hasCapturedTransition(next) || !sameLayout(next.before, next.after)) break;
      }
      lessons.push(proposal(record.mode, strategy, refs));
    }
  }
  return mergeLessons([], lessons);
}

/** Inspection-only hypotheses from two distinct current-frame readings.
 * These do not enter KnowledgeStore ranking or manufacture observed proof.
 */
export function inspectVisionCandidates(records: readonly ActionExperience[]): KnowledgeLesson[] {
  const candidates: KnowledgeLesson[]=[];
  for (const record of records) {
    if (record.provenance!=="hypothesis" || !record.dispatched || !record.after ||
        record.before.observationId===record.after.observationId || record.before.levelId!==record.after.levelId) continue;
    const pair={...record,after:record.after};
    const blocker=explainedSlide(pair);
    if (!blocker) continue;
    const beforeExits=new Set(pair.before.legalExits.map(exitKey));
    for (const exit of pair.after.legalExits) {
      const piece=pieceAt(pair.before,exit.pieceId);
      if (!piece || exit.pieceId===blocker.id || beforeExits.has(exitKey(exit))) continue;
      candidates.push(proposal(record.mode,{kind:"clear_blocker",blockerColor:blocker.color,targetColor:piece.color,gateColor:exit.gateColor},
        [evidence(pair,"candidate")]));
    }
  }
  return mergeLessons([],candidates);
}

export interface LessonQuery {
  mode: LearningMode;
  /** Current state, not the state in an earlier recorded run. */
  board?: ExperienceBoard;
  action?: ExperienceIntent;
}

export function applicableLessons(knowledge: KnowledgeSnapshot, query: LessonQuery): KnowledgeLesson[] {
  return knowledge.lessons.filter((lesson) => {
    if (lesson.status !== "observed_verified" ||
        (query.mode === "visual-only" && lesson.mode !== "visual-only")) return false;
    if (!query.board) return true;
    const { board, action } = query;
    const rule = lesson.strategy;
    if (rule.kind === "unlock_requires_lock") {
      if (action && action.kind !== "unlock") return false;
      return action ? pieceAt(board, action.pieceId)?.lock.status === "none" :
        board.pieces.some((piece) => piece.lock.status === "none");
    }
    if (action && (action.kind !== "slide" || pieceAt(board, action.pieceId)?.color !== rule.blockerColor)) return false;
    return board.pieces.some((piece) => piece.color === rule.blockerColor) &&
      board.pieces.some((piece) => piece.color === rule.targetColor && piece.id !== action?.pieceId);
  });
}

export function describeLesson(lesson: KnowledgeLesson): string {
  const rule = lesson.strategy;
  return rule.kind === "clear_blocker"
    ? `If moving a ${rule.blockerColor} blocker opens a new legal ${rule.gateColor} exit for a ${rule.targetColor} piece, consider moving the blocker first. Recheck the path on the current board.`
    : "Use Unlock only when the target is observed to be locked.";
}

/** Ranking only: successful history never makes a move legal. */
export function scoreLearnedAction(
  knowledge: KnowledgeSnapshot,
  query: { mode: LearningMode; action: ExperienceIntent; before: ExperienceBoard; expected: ExperienceBoard },
): number {
  const { action, before, expected } = query;
  if (before.levelId !== expected.levelId) return 0;
  const applicable = applicableLessons(knowledge, { mode: query.mode, board: before, action });
  if (action.kind === "unlock" && applicable.some((lesson) => lesson.strategy.kind === "unlock_requires_lock")) return -1;
  if (action.kind !== "slide") return 0;
  const exits = new Set(before.legalExits.map(exitKey));
  return applicable.some(({ strategy: rule }) => rule.kind === "clear_blocker" &&
    expected.legalExits.some((exit) => exit.pieceId !== action.pieceId && !exits.has(exitKey(exit)) &&
      exit.gateColor === rule.gateColor && pieceAt(before, exit.pieceId)?.color === rule.targetColor))
    ? 1 : 0;
}
