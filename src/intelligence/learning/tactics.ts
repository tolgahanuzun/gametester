import { createHash } from "node:crypto";
import type { ExperienceBoard, ExperienceIntent } from "./contracts.js";

export type TacticKind = "clear_blocker" | "exit_first" | "avoid_dead_action" | "dead_end_transition" | "general_tactic";

export interface TacticRecord {
  id: string;
  scopeKey: string;
  levelKey: string;
  kind: TacticKind;
  signature: string;
  rule: Record<string, unknown>;
  description: string;
  successCount: number;
  failCount: number;
  confidence: number;
  lastRunId: string;
  updatedAt: string;
}

export interface TacticSignal {
  levelKey: string;
  kind: TacticKind;
  signature: string;
  rule: Record<string, unknown>;
  description: string;
  outcome: "success" | "fail";
}

type Exit = ExperienceBoard["legalExits"][number];
const exitKey = (exit: Exit): string => JSON.stringify([exit.pieceId, exit.gateId, exit.gateColor]);
const pieceAt = (board: ExperienceBoard, pieceId: string) =>
  board.pieces.find((piece) => piece.id === pieceId);

export function computeTacticId(scopeKey: string, levelKey: string, kind: TacticKind, signature: string): string {
  return createHash("sha256")
    .update(JSON.stringify([scopeKey, levelKey, kind, signature]))
    .digest("hex");
}

export function computeTacticConfidence(successCount: number, failCount: number): number {
  return (successCount + 1) / (successCount + failCount + 2);
}

/**
 * Derive reusable algorithmic tactics from a single real browser step.
 * Works on both observed DOM boards and canvas-scanned inferred boards
 * because it relies on real browser outcome evidence (`observed_change` vs no-effect).
 */
export function extractTacticSignals(input: {
  boardFingerprint: string;
  action: ExperienceIntent;
  before: ExperienceBoard;
  expected: ExperienceBoard | null;
  outcome: { kind: string; visibleChanged: boolean; boardPixelRatio?: number | null };
  dispatched?: boolean;
  verified?: boolean;
}): TacticSignal[] {
  const { boardFingerprint, action, before, expected, outcome, dispatched = true, verified } = input;
  const signals: TacticSignal[] = [];
  if (!dispatched) return signals;
  const boardMoved =
    outcome.kind === "observed_change" ||
    outcome.kind === "visual_transition" ||
    (typeof outcome.boardPixelRatio === "number" && outcome.boardPixelRatio > 0);
  // Only an explicit host-classified no-effect counts as a durable negative tactic.
  // Never turn `uncertain` (e.g. missing after-observation) or canvas pixel progress into failure.
  const noEffect = outcome.kind === "no_meaningful_change" && !outcome.visibleChanged && !boardMoved;

  if (noEffect) {
    const actionJson = JSON.stringify(action);
    const label = action.kind === "slide"
      ? `slide ${action.pieceId} ${action.direction} ${action.distanceCells}`
      : action.kind === "merge"
        ? `merge ${action.pieceId}+${action.otherPieceId}`
        : action.kind === "exit"
          ? `exit ${action.pieceId} via ${action.gateId}`
          : `unlock ${action.pieceId}`;
    signals.push({
      levelKey: before.levelId,
      kind: "avoid_dead_action",
      signature: `${boardFingerprint}|${actionJson}`,
      rule: { boardFingerprint, action },
      description: `Avoid repeating ${label} on ${before.levelId} when the board matches this state (produced no visible change).`,
      outcome: "fail",
    });
    return signals;
  }

  // Positive cross-level tactics require verified transition proof (never unverified/modal predictions).
  if (verified !== true) return signals;

  const piece = pieceAt(before, action.pieceId);
  if (action.kind === "exit" && piece) {
    const exit = before.legalExits.find((e) => e.pieceId === action.pieceId && e.gateId === action.gateId);
    const gateColor = exit?.gateColor ?? piece.color;
    signals.push({
      levelKey: "*",
      kind: "exit_first",
      signature: JSON.stringify([piece.color, gateColor]),
      rule: { pieceColor: piece.color, gateColor },
      description: `When a ${piece.color} piece has a clear legal path to a ${gateColor} gate, prefer exiting it directly over merging.`,
      outcome: "success",
    });
  }

  if (action.kind === "slide" && piece && expected && expected.levelId === before.levelId) {
    const priorExits = new Set(before.legalExits.map(exitKey));
    const seen = new Set<string>();
    for (const nextExit of expected.legalExits) {
      if (nextExit.pieceId === action.pieceId || priorExits.has(exitKey(nextExit))) continue;
      const target = pieceAt(before, nextExit.pieceId);
      if (!target) continue;
      const sig = JSON.stringify([piece.color, target.color, nextExit.gateColor]);
      if (seen.has(sig)) continue;
      seen.add(sig);
      signals.push({
        levelKey: "*",
        kind: "clear_blocker",
        signature: sig,
        rule: { blockerColor: piece.color, targetColor: target.color, gateColor: nextExit.gateColor },
        description: `Moving a ${piece.color} blocker to open a legal ${nextExit.gateColor} exit for a ${target.color} piece leads to direct board progress.`,
        outcome: "success",
      });
    }
  }

  return signals;
}

/**
 * Score a candidate semantic action using the accumulated tactic pool.
 * Positive values boost proven progress tactics; negative values suppress
 * actions that previously produced no visible change in this board state.
 */
export function scoreActionWithTactics(
  tactics: readonly TacticRecord[],
  query: {
    levelId: string;
    boardFingerprint: string;
    action: ExperienceIntent;
    before: ExperienceBoard;
    expected: ExperienceBoard;
  },
): number {
  if (!tactics.length) return 0;
  const { levelId, boardFingerprint, action, before, expected } = query;
  if (before.levelId !== expected.levelId) return 0;
  let score = 0;
  const actionJson = JSON.stringify(action);
  const deadSig = `${boardFingerprint}|${actionJson}`;

  for (const tactic of tactics) {
    if (tactic.levelKey !== "*" && tactic.levelKey !== levelId) continue;

    if ((tactic.kind === "avoid_dead_action" || tactic.kind === "dead_end_transition") && tactic.signature === deadSig) {
      if (tactic.failCount >= 1 && tactic.failCount >= tactic.successCount) {
        return -1;
      }
      continue;
    }

    if (tactic.kind === "exit_first" && action.kind === "exit") {
      const piece = pieceAt(before, action.pieceId);
      const exit = before.legalExits.find((e) => e.pieceId === action.pieceId && e.gateId === action.gateId);
      const gateColor = exit?.gateColor ?? piece?.color;
      if (
        piece &&
        tactic.rule["pieceColor"] === piece.color &&
        tactic.rule["gateColor"] === gateColor &&
        tactic.successCount > 0
      ) {
        score = Math.max(score, 0.55 * tactic.confidence);
      }
      continue;
    }

    if (tactic.kind === "clear_blocker" && action.kind === "slide") {
      const piece = pieceAt(before, action.pieceId);
      if (!piece || tactic.rule["blockerColor"] !== piece.color || tactic.successCount === 0) continue;
      const priorExits = new Set(before.legalExits.map(exitKey));
      const opened = expected.legalExits.some(
        (exit) =>
          exit.pieceId !== action.pieceId &&
          !priorExits.has(exitKey(exit)) &&
          exit.gateColor === tactic.rule["gateColor"] &&
          pieceAt(before, exit.pieceId)?.color === tactic.rule["targetColor"],
      );
      if (opened) {
        score = Math.max(score, 0.85 * tactic.confidence);
      }
    }
  }

  return Math.max(-1, Math.min(1, score));
}

/**
 * Collect hard-blocked `${boardFingerprint}|${actionJson}` keys for the current level
 * from persisted dead-end transitions and repeatedly failing dead actions.
 */
export function collectBlockedTransitions(
  tactics: readonly TacticRecord[],
  levelId: string,
): Set<string> {
  const blocked = new Set<string>();
  for (const tactic of tactics) {
    if (tactic.levelKey !== levelId) continue;
    if (tactic.kind === "dead_end_transition" && tactic.failCount >= 1) {
      blocked.add(tactic.signature);
    } else if (tactic.kind === "avoid_dead_action" && tactic.failCount >= 2 && tactic.failCount > tactic.successCount) {
      blocked.add(tactic.signature);
    }
  }
  return blocked;
}

/**
 * Select concise tactics for the current level (plus cross-level tactics).
 * Negative constraints (`dead_end_transition`, `avoid_dead_action`) are ordered
 * by `failCount DESC` so the strongest warnings never get buried below positive
 * tactics sorted by `confidence DESC`.
 */
export function describeTopTactics(
  tactics: readonly TacticRecord[],
  levelId?: string,
  limit = 8,
): string[] {
  if (!tactics.length) return [];
  const relevant = tactics.filter((t) => {
    if (t.levelKey === "*") return true;
    return levelId ? t.levelKey === levelId : false;
  });
  const isNegative = (t: TacticRecord) =>
    t.kind === "dead_end_transition" || t.kind === "avoid_dead_action";

  const negatives = relevant
    .filter(isNegative)
    .sort((a, b) => {
      const aDeadEnd = a.kind === "dead_end_transition" ? 1 : 0;
      const bDeadEnd = b.kind === "dead_end_transition" ? 1 : 0;
      if (aDeadEnd !== bDeadEnd) return bDeadEnd - aDeadEnd;
      if (b.failCount !== a.failCount) return b.failCount - a.failCount;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  const positives = relevant
    .filter((t) => !isNegative(t))
    .sort((a, b) => {
      const aLevel = levelId && a.levelKey === levelId ? 1 : 0;
      const bLevel = levelId && b.levelKey === levelId ? 1 : 0;
      if (aLevel !== bLevel) return bLevel - aLevel;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return b.successCount - a.successCount;
    });

  const ordered = [...negatives.slice(0, Math.min(4, limit)), ...positives];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of ordered) {
    if (seen.has(t.description)) continue;
    seen.add(t.description);
    out.push(t.description);
    if (out.length >= limit) break;
  }
  return out;
}
