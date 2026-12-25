import crypto from "node:crypto";
import { z } from "zod";
import type { Observation } from "../contracts/observation.js";
import type { Scenario } from "../contracts/manifest.js";
import type { PlannedAction, PolicyDecision } from "../policies/policy.js";
import {
  applicableLessons, collectBlockedTransitions, describeLesson, describeTopTactics, scoreActionWithTactics, scoreLearnedAction,
  type ExperienceBoard, type KnowledgeSnapshot, type LearningScope, type TacticRecord, type TacticSignal,
} from "./learning/index.js";
import { describeGateRequirements, listLegalExits, matchesPredictedBoard, parseBoardState, pieceShape, planBoard, resolveCalibration, toBrowserAction, validateSemanticAction, type BoardState, type GameMap, type SemanticAction, type VisibleDom } from "./map/index.js";
import type { VersionedGameMap } from "./registry.js";

export const IntelligenceOptionsSchema = z.object({
  mode: z.enum(["assist", "auto"]).default("assist"),
  learn: z.boolean().default(true),
  levelGoal:z.boolean().default(false),
  allowSourceMap:z.boolean().default(false),
  branches: z.number().int().min(1).max(3).default(1),
  checkpointRunId: z.string().regex(/^run_[a-f0-9]+$/).optional(),
}).strict();
export type IntelligenceOptions = z.input<typeof IntelligenceOptionsSchema>;

export interface FrozenIntelligence extends VersionedGameMap {
  scope: LearningScope;
  knowledge: KnowledgeSnapshot;
  mode: "assist" | "auto";
  learn: boolean;
  levelGoal?:boolean;
  /** Per-run consent for source-derived map data only, not general probes or source analysis. */
  allowSourceMap?:boolean;
  strategy: "safe" | "creative" | "learned";
  branches: number;
  checkpoint?: import("./checkpoint.js").EngineCheckpoint;
}
export interface RenderedBoard {
  level: string;
  rect: { x: number; y: number; width: number; height: number };
  phase: "playing" | "complete" | "failed";
  invalid?: boolean;
  pieces: Array<{ id: string | null; cells: Array<{ x: number; y: number }>; color: string; locked?: boolean }>;
}

// Serialized by Playwright in compiled and tsx subprocesses. Avoid nested
// named-function rewriting. Read only what is displayed, except an explicitly
// allowed assisted piece ID (never hidden board state or page code).
export const BOARD_CAPTURE = {
  read(input: { config: VisibleDom; assisted: boolean }): RenderedBoard | null {
    try {
      const visible = {
        rect(node: Element | null) {
          if (!node || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
          const r = node.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.top < 0 || r.right > innerWidth + 0.1 || r.bottom > innerHeight + 0.1) return null;
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        },
        center(r: {x:number;y:number;width:number;height:number}) {
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        },
      };
      const c = input.config;
      const board = document.querySelector(c.boardSelector);
      const rect = visible.rect(board);
      const levelNode = document.querySelector(c.levelSelector);
      if (!board || !rect || !visible.rect(levelNode) || !(levelNode instanceof HTMLElement)) return null;
      const phase = c.failedSelector && visible.rect(document.querySelector(c.failedSelector)) ? "failed"
        : c.completeSelector && visible.rect(document.querySelector(c.completeSelector)) ? "complete"
          : "playing";
      const result: RenderedBoard = { level: levelNode.innerText.trim(), rect, phase, pieces: [] };
      for (const piece of board.querySelectorAll(c.pieceSelector)) {
        const r = visible.rect(piece);
        if (!r) { result.invalid = true; break; }
        const nodes = c.cellSelector ? [...piece.querySelectorAll(c.cellSelector)] : [piece];
        const cells: RenderedBoard["pieces"][number]["cells"] = [];
        let color = "";
        for (const node of nodes) {
          const box = visible.rect(node);
          if (!box) { result.invalid = true; break; }
          const center = visible.center(box);
          const at = document.elementFromPoint(center.x, center.y);
          // Overlay defeats visibility. Do not mine pieces obscured by a modal.
          if (!at || (at !== node && !node.contains(at))) { result.invalid = true; break; }
          const paint = getComputedStyle(node).backgroundColor;
          if (color && color !== paint) result.invalid = true;
          color = paint;
          cells.push(center);
        }
        if (cells.length !== nodes.length || cells.length === 0 || !Object.hasOwn(c.palette, color)) result.invalid = true;
        if (result.invalid) break;
        const lock = c.lockedSelector ? visible.rect(piece.querySelector(c.lockedSelector)) !== null : undefined;
        result.pieces.push({ id: input.assisted && c.pieceIdAttribute ? piece.getAttribute(c.pieceIdAttribute) : null, cells, color: c.palette[color]!, locked:lock });
      }
      return result;
    } catch { return null; }
  },
}.read;

export function materializeBoard(
  engine: FrozenIntelligence, observation: Observation, raw: RenderedBoard | null, attempt: number,
  prior?: BoardState | null,
): BoardState | null {
  const level = engine.map.levels.find((l) => l.id === raw?.level);
  if (!raw || raw.invalid || !level || (raw.phase === "playing" && raw.pieces.length === 0)) return null;
  const { rows, cols } = level.topology;
  const { rect } = raw;
  const used = new Set<string>();
  let pieces: BoardState["pieces"] = [];
  try {
    for (const piece of raw.pieces) {
      const cells = piece.cells.map(({ x,y }) => [Math.floor((y-rect.y)*rows/rect.height), Math.floor((x-rect.x)*cols/rect.width)] as [number,number])
        .sort(([ar,ac],[br,bc]) => ar-br || ac-bc);
      const signature = JSON.stringify(cells);
      const known = prior?.pieces.find((p) => p.color === piece.color && JSON.stringify([...p.cells].sort(([ar,ac],[br,bc])=>ar-br||ac-bc)) === signature);
      const fallback = `p-${cells[0]![0]}-${cells[0]![1]}`;
      let id = piece.id ?? known?.id ?? fallback;
      if (used.has(id)) id = fallback;
      if (used.has(id)) return null;
      used.add(id);
      const shape = pieceShape(engine.map,cells);
      pieces.push({ id, color: piece.color, cells, lock: { status: piece.locked===undefined?"unknown":piece.locked?"locked":"none" }, ...(shape ? { shape } : {}) });
    }
    // A map that models unlocks cannot infer them from bare rectangles.
    if (!engine.map.rules.some((rule) => rule.type === "ability")) {
      pieces = pieces.map((p) => ({ ...p, lock: { status: "none" } }));
    }
    const board = {
      observationId: observation.observationId, stateId: observation.observationId, mapVersion: engine.map.rulesetVersion,
      levelId: level.id, attempt, phase: raw.phase, confidence: "observed", pieces,
      counters: { pieces: pieces.length }, uncertainties: [],
      calibration: { observationId: observation.observationId, viewportCss: observation.viewportCss, boardRect: rect },
    };
    return parseBoardState(board, engine.map);
  } catch {
    return null;
  }
}

export function boardFingerprint(board: BoardState): string {
  const data = board.pieces.map((p) => JSON.stringify([
    p.color, p.shape ?? null, p.lock.status, p.cells.map((c) => c.join(",")).sort(),
  ])).sort();
  return crypto.createHash("sha256").update(JSON.stringify([board.levelId, data])).digest("hex");
}
export const experienceBoard = (map: GameMap, board: BoardState): ExperienceBoard => ({
  observationId: board.observationId, levelId: board.levelId, pieces: board.pieces,
  legalExits: listLegalExits(map, board),
});

export interface SemanticGuard {
  before: BoardState;
  action: SemanticAction;
  expected: BoardState;
}
export type MappedAction = PlannedAction & { semanticGuard: SemanticGuard };

interface Candidate {
  id: string;
  reason: string;
  actions: SemanticAction[];
  score: number;
  completeInSimulation?: boolean;
}

export interface MapAdvisory {
  mapVersion: string;
  knowledgeRevision: number;
  observationId: string;
  status: string;
  candidates: Array<{ id: string; reason: string; actions: SemanticAction[] }>;
  lessons: string[];
  vision?: { levels: Array<{ id: string; rows: number; cols: number }>; controls: GameMap["controls"] };
  helperRecommended?: boolean;
  levelFailureCount?: number;
}

function narrowVisionLevels(levels: GameMap["levels"], observation: Observation): Array<{ id: string; rows: number; cols: number }> {
  const all = levels.map(({ id, topology: { rows, cols } }) => ({ id, rows, cols }));
  const text = observation.textSummary ?? "";
  if (!text) return all;
  const levelMatch = /\b(?:LEVEL|LVL|BÖLÜM|BOLUM|SEVİYE|SEVIYE)\s*0*(\d{1,4})\b/i.exec(text) ?? /\bL0*(\d{1,4})\b/.exec(text);
  if (!levelMatch) return all;
  const num = Number(levelMatch[1]);
  if (!Number.isFinite(num) || num <= 0) return all;
  const target = all.filter((lvl) => {
    const idMatch = /^L0*(\d+)$/i.exec(lvl.id);
    return idMatch ? Number(idMatch[1]) === num : false;
  });
  return target.length > 0 ? target : all;
}

const MAX_INFERRED_NO_EFFECT_STREAK = 2;
const MAX_INFERRED_WITHOUT_MODEL = 24;
const MAX_INFERRED_STATE_VISITS = 2;
const MAX_INFERRED_NO_PROGRESS_OSCILLATIONS = 2;

export class IntelligenceSession {
  readonly counters = {
    mapLookups: 0,
    mappedActions: 0,
    verifiedTransitions: 0,
    canvasVerifiedTransitions: 0,
    deadEndsBlocked: 0,
    guardMisses: 0,
    learnedReorders: 0,
    visualFallbacks: 0,
    inferredActions: 0,
  };
  lastVisionBoardRejection: string | null = null;
  private board: BoardState | null = null;
  private candidates: Candidate[] = [];
  private queue: SemanticAction[] = [];
  private suppressedFingerprint: string | null = null;
  private inferredSuppressedActions = new Set<string>();
  private inferredDeadEndActions = new Set<string>();
  private inferredRecentHistory: Array<{ levelId: string; fp: string; actionKey: string; action: SemanticAction; irreversible: boolean }> = [];
  private inferredDeadlockLevel: string | null = null;
  private lastDeadlockObservationId: string | null = null;
  private deadlockEpisodeActive = false;
  private pendingDeadEndSignals: TacticSignal[] = [];
  private levelFailureCounts = new Map<string, number>();
  private helperEscalateLevels = new Set<string>();
  private lastPlanStatus: string = "unknown";
  private lastLevelMoves = new Map<string, number>();
  private lastLevelPieces = new Map<string, number>();
  private activeLevelId: string | null = null;
  private inferredNoEffectStreak = 0;
  private inferredSinceModelCall = 0;
  private inferredFallbackNeeded = false;
  private inferredStateVisits = new Map<string, number>();
  private inferredLastCellCount: number | null = null;
  private inferredOscillationStreak = 0;
  private inferredLoopDetected = false;
  private attempt = 1;
  private lastLevel: string | null = null;
  private lastPhase: RenderedBoard["phase"] | null = null;
  private tactics: TacticRecord[] = [];

  constructor(readonly config: FrozenIntelligence, readonly observationMode: Scenario["observationMode"], initialTactics: readonly TacticRecord[] = []) {
    this.setTactics(initialTactics);
  }
  get mode() { return this.observationMode === "visual-only" && !this.config.allowSourceMap ? "visual-only" : "source-assisted"; }
  get currentBoard() { return this.board; }
  setTactics(tactics: readonly TacticRecord[]) {
    this.tactics = [...tactics];
    for (const t of this.tactics) {
      if (t.kind === "dead_end_transition" && t.failCount >= 1) {
        this.inferredDeadEndActions.add(t.signature);
      }
    }
  }
  upsertTactic(record: TacticRecord) {
    const idx = this.tactics.findIndex((t) => t.id === record.id);
    if (idx >= 0) this.tactics[idx] = record;
    else this.tactics.push(record);
    if (record.kind === "dead_end_transition" && record.failCount >= 1) {
      this.inferredDeadEndActions.add(record.signature);
    }
  }
  getLevelFailures(levelId: string): number {
    return this.levelFailureCounts.get(levelId) ?? 0;
  }
  markHelperConsulted(levelId?: string | null) {
    if (levelId) this.helperEscalateLevels.delete(levelId);
    else this.helperEscalateLevels.clear();
  }
  invalidate() {
    this.queue = [];
    this.candidates = [];
    this.board = null;
    this.inferredFallbackNeeded = false;
  }

  private resetInferredTracking(clearSuppressed = true) {
    if (clearSuppressed) {
      this.inferredSuppressedActions.clear();
      this.inferredRecentHistory = [];
    }
    this.deadlockEpisodeActive = false;
    this.inferredNoEffectStreak = 0;
    this.inferredSinceModelCall = 0;
    this.inferredFallbackNeeded = false;
    this.inferredStateVisits.clear();
    this.inferredLastCellCount = null;
    this.inferredOscillationStreak = 0;
    this.inferredLoopDetected = false;
  }

  /** Drain dead-end signals produced during `query()` so the runner persists them through one path. */
  drainPendingDeadEndSignals(): TacticSignal[] {
    if (!this.pendingDeadEndSignals.length) return [];
    const out = this.pendingDeadEndSignals;
    this.pendingDeadEndSignals = [];
    return out;
  }

  /**
   * Conflict-directed backjumping on deadlock / reset / failure:
   * counts DISTINCT deadlock episodes (ignoring repeated frames of the same
   * open modal until an actual reset/recovery/new progress occurs), finds the
   * last unblocked `merge` (falling back to non-`exit` moves), records it as
   * `dead_end_transition`, and queues it once for persistence.
   */
  recordEpisodeFailure(observationId: string, reason: string, explicitLevelId?: string): TacticSignal | null {
    if (this.lastDeadlockObservationId === observationId || this.deadlockEpisodeActive) return null;
    this.lastDeadlockObservationId = observationId;
    this.deadlockEpisodeActive = true;
    const levelId = explicitLevelId ?? this.activeLevelId ?? this.inferredRecentHistory.at(-1)?.levelId ?? this.lastLevel;
    const levelHistory = levelId
      ? this.inferredRecentHistory.filter((entry) => entry.levelId === levelId)
      : this.inferredRecentHistory;

    let chosen: { levelId: string; fp: string; actionKey: string; action: SemanticAction; irreversible: boolean } | undefined;
    // Prefer blocking the last unblocked `merge` (the primary cause of oversized
    // deadlock pieces); never poison a legal `exit` move as a dead end.
    for (let i = levelHistory.length - 1; i >= 0; i--) {
      const candidate = levelHistory[i]!;
      if (candidate.action.kind === "merge" && !this.inferredDeadEndActions.has(candidate.actionKey)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      for (let i = levelHistory.length - 1; i >= 0; i--) {
        const candidate = levelHistory[i]!;
        if (candidate.action.kind !== "exit" && !this.inferredDeadEndActions.has(candidate.actionKey)) {
          chosen = candidate;
          break;
        }
      }
    }

    const targetLevel = chosen?.levelId ?? levelId;
    if (targetLevel) {
      const nextCount = (this.levelFailureCounts.get(targetLevel) ?? 0) + 1;
      this.levelFailureCounts.set(targetLevel, nextCount);
      this.inferredDeadlockLevel = targetLevel;
      if (nextCount >= 2) this.helperEscalateLevels.add(targetLevel);
      this.inferredFallbackNeeded = true;
    }

    if (!chosen) return null;
    this.inferredDeadEndActions.add(chosen.actionKey);
    this.counters.deadEndsBlocked++;
    const actionLabel = chosen.action.kind === "slide"
      ? `slide ${chosen.action.pieceId} ${chosen.action.direction} ${chosen.action.distanceCells}`
      : chosen.action.kind === "merge"
        ? `merge ${chosen.action.pieceId}+${chosen.action.otherPieceId}`
        : chosen.action.kind === "exit"
          ? `exit ${chosen.action.pieceId} via ${chosen.action.gateId}`
          : `unlock ${chosen.action.pieceId}`;
    return {
      levelKey: chosen.levelId,
      kind: "dead_end_transition",
      signature: chosen.actionKey,
      rule: { boardFingerprint: chosen.fp, action: chosen.action, reason },
      description: `Avoid dead-end ${actionLabel} on ${chosen.levelId} (led to ${reason}; blocked across attempts and runs).`,
      outcome: "fail",
    };
  }

  /**
   * Record a model-only deadlock claim (`screenEvent: "deadlock"`) as an
   * in-run recovery signal (bumps failure count for escalation/helper),
   * WITHOUT persisting a durable hard-prune into `learning.sqlite`.
   */
  noteModelDeadlockClaim(observationId: string, explicitLevelId?: string): void {
    if (this.lastDeadlockObservationId === observationId || this.deadlockEpisodeActive) return;
    this.lastDeadlockObservationId = observationId;
    this.deadlockEpisodeActive = true;
    const targetLevel = explicitLevelId ?? this.activeLevelId ?? this.inferredRecentHistory.at(-1)?.levelId ?? this.lastLevel;
    if (targetLevel) {
      const nextCount = (this.levelFailureCounts.get(targetLevel) ?? 0) + 1;
      this.levelFailureCounts.set(targetLevel, nextCount);
      this.inferredDeadlockLevel = targetLevel;
      if (nextCount >= 2) this.helperEscalateLevels.add(targetLevel);
      this.inferredFallbackNeeded = true;
    }
  }

  /**
   * Reconcile a deferred post-action scan against its original semantic guard
   * WITHOUT double-counting `mappedActions` or `inferredActions`.
   * Call ONLY with an independent scanner board (`scanCanvasBoard`), never a
   * model-supplied `boardObservation`.
   */
  reconcileCanvas(guard: SemanticGuard, after: BoardState | null, dispatched: boolean): "passed" | "unverified" {
    const canvasVerified = dispatched && after !== null &&
      guard.before.confidence !== "observed" &&
      after.observationId !== guard.before.observationId &&
      after.uncertainties.length === 0 &&
      after.mapVersion === guard.expected.mapVersion &&
      after.levelId === guard.expected.levelId &&
      after.phase === guard.expected.phase &&
      boardFingerprint(guard.expected) === boardFingerprint(after);
    if (canvasVerified) {
      this.counters.verifiedTransitions++;
      this.counters.canvasVerifiedTransitions++;
      return "passed";
    }
    return "unverified";
  }

  recordModelDecision() {
    this.inferredSinceModelCall = 0;
    this.inferredNoEffectStreak = 0;
    this.inferredFallbackNeeded = false;
  }

  recordOutcome(
    guard: SemanticGuard,
    outcome: { kind: string; boardPixelRatio?: number | null; visibleChanged: boolean; scopeChanged?: boolean },
  ) {
    if (outcome.scopeChanged) {
      this.resetInferredTracking(true);
      return;
    }
    if (guard.before.confidence === "observed") return;
    this.inferredSinceModelCall++;
    const fp = boardFingerprint(guard.before);
    const cellsNow = guard.before.pieces.reduce((sum, p) => sum + p.cells.length, 0);
    if (this.inferredLastCellCount !== null && cellsNow < this.inferredLastCellCount) {
      // Genuine progress (cells exited the board): clear oscillation memory.
      this.inferredStateVisits.clear();
      this.inferredOscillationStreak = 0;
      this.inferredLoopDetected = false;
    }
    this.inferredLastCellCount = cellsNow;
    const visits = (this.inferredStateVisits.get(fp) ?? 0) + 1;
    this.inferredStateVisits.set(fp, visits);
    const actionKey = `${fp}|${JSON.stringify(guard.action)}`;
    this.activeLevelId = guard.before.levelId;
    const irreversible = guard.action.kind === "merge" || guard.action.kind === "exit";
    this.inferredRecentHistory.push({ levelId: guard.before.levelId, fp, actionKey, action: guard.action, irreversible });
    if (this.inferredRecentHistory.length > 24) {
      this.inferredRecentHistory.splice(0, this.inferredRecentHistory.length - 24);
    }
    const noEffect = outcome.kind === "no_meaningful_change" ||
      (!outcome.visibleChanged && outcome.kind !== "visual_transition" && !(typeof outcome.boardPixelRatio === "number" && outcome.boardPixelRatio > 0));
    if (noEffect) {
      this.inferredNoEffectStreak++;
      this.inferredSuppressedActions.add(actionKey);
      if (this.inferredNoEffectStreak >= MAX_INFERRED_NO_EFFECT_STREAK) {
        this.inferredFallbackNeeded = true;
      }
    } else {
      this.inferredNoEffectStreak = 0;
      this.deadlockEpisodeActive = false;
    }
    // Oscillation/ping-pong guard: if we keep returning to the same board
    // state without reducing remaining cells, suppress the repeating move and
    // hand control back to the LLM.
    if (visits >= MAX_INFERRED_STATE_VISITS) {
      this.inferredSuppressedActions.add(actionKey);
      this.inferredOscillationStreak++;
      if (this.inferredOscillationStreak >= MAX_INFERRED_NO_PROGRESS_OSCILLATIONS) {
        this.inferredLoopDetected = true;
        this.inferredFallbackNeeded = true;
      }
    }
    if (this.inferredSinceModelCall >= MAX_INFERRED_WITHOUT_MODEL) {
      this.inferredFallbackNeeded = true;
    }
  }

  observe(observation: Observation, raw: RenderedBoard | null, expected?: BoardState) {
    if (raw?.level && this.lastLevel !== null && (raw.level !== this.lastLevel ||
        (raw.phase === "playing" && this.lastPhase !== null && this.lastPhase !== "playing"))) {
      this.attempt++;
      this.queue = [];
      this.suppressedFingerprint = null;
      this.resetInferredTracking(true);
    }
    if (raw?.level) { this.lastLevel = raw.level; this.lastPhase = raw.phase; }
    this.board = materializeBoard(this.config, observation, raw, this.attempt, expected ?? this.board);
    return this.board;
  }

  acceptVisionBoard(observation:Observation,value:unknown) {
    this.lastVisionBoardRejection = null;
    if (this.board) { this.lastVisionBoardRejection = "already_observed"; return false; }
    if (this.mode==="visual-only") { this.lastVisionBoardRejection = "visual_only"; return false; }
    if (!value || typeof value!=="object") { this.lastVisionBoardRejection = "invalid_payload"; return false; }
    const raw=value as Record<string,unknown>;
    const levelId=raw["levelId"];
    if (typeof levelId!=="string") { this.lastVisionBoardRejection = "missing_level_id"; return false; }
    const level=this.config.map.levels.find((item)=>item.id===levelId);
    if (!level) { this.lastVisionBoardRejection = `unknown_level:${levelId}`; return false; }
    try {
      const calibration=raw["boardRect"] ? {observationId:observation.observationId,viewportCss:observation.viewportCss,boardRect:raw["boardRect"]}
        : resolveCalibration(level,observation);
      const parsed=parseBoardState({
        stateId:observation.observationId,mapVersion:this.config.map.rulesetVersion,levelId,
        attempt:this.attempt,observationId:observation.observationId,phase:"playing",confidence:"inferred",
        pieces:raw["pieces"],calibration,uncertainties:[],
      },this.config.map);
      if (parsed.pieces.length===0) { this.lastVisionBoardRejection = "empty_pieces"; return false; }
      if (!parsed.calibration) { this.lastVisionBoardRejection = "missing_calibration"; return false; }
      this.board=parsed;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastVisionBoardRejection = `parse_error:${msg.slice(0, 160)}`;
      return false;
    }
  }

  query(observation: Observation): MapAdvisory {
    this.candidates = [];
    const { mapVersion, knowledge, map, strategy } = this.config;
    const base: MapAdvisory = { mapVersion, knowledgeRevision: knowledge.revision, observationId: observation.observationId, status: "unknown", candidates: [], lessons: [] };
    const board = this.board;
    const textSummary = observation.textSummary ?? "";
    const levelMatch = /\b(?:LEVEL|LVL|BÖLÜM|BOLUM|SEVİYE|SEVIYE)\s*0*(\d{1,4})\b/i.exec(textSummary);
    const detectedLevelId = levelMatch ? `L${String(Number(levelMatch[1])).padStart(2, "0")}` : board?.levelId ?? this.activeLevelId;
    if (detectedLevelId && /\bMoves\s+(\d+)\b/i.test(textSummary)) {
      const movesNow = Number(/\bMoves\s+(\d+)\b/i.exec(textSummary)![1]);
      const prevMoves = this.lastLevelMoves.get(detectedLevelId);
      const piecesMatch = /\bPieces\s+(\d+)\b/i.exec(textSummary);
      const piecesNow = piecesMatch ? Number(piecesMatch[1]) : undefined;
      const prevPieces = this.lastLevelPieces.get(detectedLevelId);
      const regressed =
        (prevMoves !== undefined && prevMoves >= 2 && movesNow < prevMoves && movesNow <= 1) ||
        (prevPieces !== undefined && piecesNow !== undefined && piecesNow > prevPieces && movesNow === 0);
      if (regressed && this.inferredRecentHistory.some((h) => h.levelId === detectedLevelId && h.action.kind === "merge")) {
        const sig = this.recordEpisodeFailure(observation.observationId, "reset_or_regression", detectedLevelId);
        if (sig) this.pendingDeadEndSignals.push(sig);
      }
      this.lastLevelMoves.set(detectedLevelId, movesNow);
      if (piecesNow !== undefined) this.lastLevelPieces.set(detectedLevelId, piecesNow);
    }
    const isDeadlockDialog = /\b(no way out|can't reach its gate|stuck piece|deadlock)\b/i.test(textSummary);
    if (isDeadlockDialog) {
      const sig = this.recordEpisodeFailure(observation.observationId, "deadlock");
      if (sig) this.pendingDeadEndSignals.push(sig);
    }
    const deadlockHints = isDeadlockDialog
      ? [
          "DEADLOCK DIALOG DETECTED: Do NOT close the dialog to stay on an unsolvable board. " +
          "Use Undo, Split Piece (if a ticket is available), or Replay/Reset to recover cleanly.",
        ]
      : [];
    const campaignHints: string[] = [];
    if (/\b(?:daily puzzle|play free daily|obsidian friday)\b|\blevel\s*★/i.test(textSummary)) {
      campaignHints.push(
        "CAMPAIGN GUARD: Do NOT enter or stay in Daily Puzzle / special bonus levels (LEVEL ★). " +
        "Stay on main campaign levels; if currently inside a Daily Puzzle, exit back to the main menu/campaign.",
      );
    } else if (/\bout of lives\b/i.test(textSummary)) {
      campaignHints.push(
        "CAMPAIGN GUARD: Out of Lives dialog detected. Do NOT tap 'Play Free Daily Puzzle'. " +
        "Prefer '+1 Life' / 'Full Refill' (if coins allow) or return to Main Menu.",
      );
    }
    if (!board || board.observationId !== observation.observationId || board.phase !== "playing") {
      this.counters.visualFallbacks++;
      const earlyHints = [...deadlockHints, ...campaignHints];
      if (earlyHints.length) base.lessons = earlyHints;
      // A visual-only VLM must not be gifted a hidden level map. An explicit
      // source-assisted canvas run can use the schema for current-frame reading.
      return this.mode === "visual-only" || this.config.mode!=="auto" ? base : { ...base, vision: {
        levels: narrowVisionLevels(map.levels, observation), controls: map.controls,
      } };
    }
    const verifiedLessons = applicableLessons(knowledge, { mode: this.mode, board: experienceBoard(map,board) }).map(describeLesson);
    const levelDef = map.levels.find((v) => v.id === board.levelId);
    const gateRules = levelDef ? describeGateRequirements(levelDef) : [];
    const tacticHints = describeTopTactics(this.tactics, board.levelId, 8);
    const failureCount = this.getLevelFailures(board.levelId);
    this.activeLevelId = board.levelId;
    base.levelFailureCount = failureCount;
    base.helperRecommended = this.helperEscalateLevels.has(board.levelId);
    const deadEndMemoryHints = this.inferredDeadlockLevel === board.levelId || failureCount > 0
      ? [
          `DEADLOCK MEMORY on ${board.levelId} (${failureCount} failure(s)): a previous move sequence led to a deadlock / reset. ` +
          `Dead-end transitions are hard-pruned; choose a different merge/exit order or keep pieces smaller.`,
        ]
      : [];
    const loopHints = this.inferredLoopDetected
      ? [
          `LOOP DETECTED on ${board.levelId}: repeated sliding returned to the same board state without clearing any cells. ` +
          `Do NOT slide the same piece back and forth. If a piece shows a warning/exclamation mark (!), is too wide for its gate, ` +
          `or no valid exit exists, use Undo or Free Reset to restart cleanly.`,
        ]
      : [];
    base.lessons = [...new Set([...deadlockHints, ...campaignHints, ...deadEndMemoryHints, ...loopHints, ...gateRules, ...verifiedLessons, ...tacticHints])];
    if (board.confidence==="observed" && boardFingerprint(board) === this.suppressedFingerprint) return { ...base, status: "guard_diverged" };
    if (board.confidence==="inferred" && this.inferredFallbackNeeded) {
      this.counters.visualFallbacks++;
      return { ...base, status: "guard_diverged" };
    }
    if (this.queue.length) return { ...base, status: "guarded_route_continuation" };
    const scoreAction = (action:SemanticAction,before:BoardState,expected:BoardState) => {
      const beforeExp = experienceBoard(map, before);
      const expectedExp = experienceBoard(map, expected);
      const lessonScore = knowledge.lessons.length
        ? scoreLearnedAction(knowledge, { mode: this.mode, action, before: beforeExp, expected: expectedExp })
        : 0;
      const tacticScore = this.tactics.length
        ? scoreActionWithTactics(this.tactics, {
            levelId: before.levelId,
            boardFingerprint: boardFingerprint(before),
            action,
            before: beforeExp,
            expected: expectedExp,
          })
        : 0;
      return lessonScore + tacticScore;
    };
    const persistedBlocked = collectBlockedTransitions(this.tactics, board.levelId);
    const isBlockedTransition = (state: BoardState, action: SemanticAction): boolean => {
      const key = `${boardFingerprint(state)}|${JSON.stringify(action)}`;
      return this.inferredDeadEndActions.has(key) || persistedBlocked.has(key);
    };
    const result = planBoard(map, board, {
      strategy: strategy === "creative" ? "creative" : "safe",
      ...(strategy !== "creative" && (knowledge.lessons.length || this.tactics.length) ? { scoreAction } : {}),
      ...(strategy !== "creative" && (this.inferredDeadEndActions.size || persistedBlocked.size) ? { isBlockedTransition } : {}),
    });
    this.counters.mapLookups++;
    this.lastPlanStatus = result.status;
    base.status = result.status;
    const level=map.levels.find((v)=>v.id===board.levelId);
    const calibration=board.calibration??(level?resolveCalibration(level,observation):null);
    const fingerprint = board.confidence === "inferred" ? boardFingerprint(board) : null;
    const original = result.candidates.flatMap((candidate, i) => {
      const first = candidate.actions[0];
      if (!first || !calibration || !toBrowserAction(map,board,first,calibration,{allowInferred:this.config.mode==="auto"})) return [];
      if (fingerprint) {
        const key = `${fingerprint}|${JSON.stringify(first)}`;
        if (this.inferredSuppressedActions.has(key) || this.inferredDeadEndActions.has(key) || persistedBlocked.has(key)) {
          this.counters.deadEndsBlocked++;
          return [];
        }
      }
      const expected = validateSemanticAction(map, board, first);
      const lessonScore = first && expected ? scoreLearnedAction(knowledge,{
        mode: this.mode, action: first, before: experienceBoard(map,board), expected: experienceBoard(map,expected),
      }) : 0;
      const tacticScore = first && expected && this.tactics.length ? scoreActionWithTactics(this.tactics, {
        levelId: board.levelId,
        boardFingerprint: boardFingerprint(board),
        action: first,
        before: experienceBoard(map, board),
        expected: experienceBoard(map, expected),
      }) : 0;
      return [{
        id: `${observation.observationId}:${i}`,
        reason: candidate.reason,
        actions: candidate.actions,
        score: lessonScore + tacticScore,
        completeInSimulation: result.status === "route_found" && i === 0,
      }];
    });
    this.candidates = strategy === "creative" ? original : [...original].sort((a,b)=>b.score-a.score);
    if (original[0] && this.candidates[0]?.id !== original[0].id) this.counters.learnedReorders++;
    base.candidates = this.candidates.map(({ id,reason,actions })=>({id,reason,actions}));
    if (!base.candidates.length && result.candidates.length) {
      if (fingerprint) {
        this.counters.visualFallbacks++;
        base.status = "guard_diverged";
      } else {
        base.status = "unprojectable";
      }
    }
    return base;
  }

  planned(observation: Observation, candidateId?: string): PolicyDecision | null {
    const board = this.board;
    if (!board || board.observationId !== observation.observationId) return null;
    if (board.confidence === "inferred" && this.inferredFallbackNeeded && typeof candidateId !== "string") return null;
    let current = this.queue[0];
    let picked: Candidate | undefined;
    if (!current) {
      picked = typeof candidateId === "string" ? this.candidates.find((v)=>v.id===candidateId)
        : this.config.mode === "auto" ? this.candidates[0] : undefined;
      current = picked?.actions[0];
    }
    if (!current) return null;
    if (board.confidence === "inferred" && typeof candidateId !== "string") {
      const failures = this.getLevelFailures(board.levelId);
      // Gate the ACTUAL selected candidate, not the planner's overall status:
      // if the winning route was suppressed/filtered and only a partial fallback
      // remains, do NOT auto-execute it after a failure.
      if (failures >= 1 && picked?.completeInSimulation !== true) return null;
    }
    const { map } = this.config;
    const level = map.levels.find((v)=>v.id===board.levelId);
    const calibration = board.calibration ?? (level ? resolveCalibration(level,observation) : null);
    const expected = validateSemanticAction(map, board, current);
    const spec = calibration ? toBrowserAction(map, board, current, calibration,{allowInferred:this.config.mode==="auto"}) : null;
    if (!expected || !spec) {
      this.queue = [];
      return null;
    }
    // Always re-read before the next step. Model-inferred coordinates are
    // hints only; never replay an inferred multi-action chain.
    this.queue = board.confidence === "observed" ? (picked ? picked.actions.slice(1) : this.queue.slice(1)) : [];
    const planned: MappedAction = { spec, semanticGuard: { before:board, action:current, expected }, description:`Map ${current.kind} ${current.pieceId}` };
    return { plan:[planned], source:"intelligence", decisionOutcome:"action" };
  }

  confirm(guard: SemanticGuard, after: BoardState | null, dispatched: boolean): "unverified"|"passed"|"failed" {
    this.counters.mappedActions++;
    if (guard.before.confidence !== "observed") {
      this.counters.inferredActions++;
      this.queue=[];
      const canvasVerified = dispatched && after !== null &&
        after.observationId !== guard.before.observationId &&
        after.uncertainties.length === 0 &&
        after.mapVersion === guard.expected.mapVersion &&
        after.levelId === guard.expected.levelId &&
        after.phase === guard.expected.phase &&
        boardFingerprint(guard.expected) === boardFingerprint(after);
      if (canvasVerified) {
        this.counters.verifiedTransitions++;
        this.counters.canvasVerifiedTransitions++;
        return "passed" as const;
      }
      return "unverified" as const;
    }
    const verified = dispatched && guard.before.confidence === "observed" && after !== null &&
      after.observationId !== guard.before.observationId && matchesPredictedBoard(guard.expected,after);
    if (verified) this.counters.verifiedTransitions++;
    else {
      this.queue = [];
      this.counters.guardMisses++;
      if (after) this.suppressedFingerprint = boardFingerprint(after);
    }
    return verified ? "passed" as const : "failed" as const;
  }
}
