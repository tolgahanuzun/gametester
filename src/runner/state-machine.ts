import type { GoalVerification, RunState, StopReason, Verdict } from "../contracts/run.js";
import { isTerminalState } from "../contracts/run.js";

const TRANSITIONS: Record<RunState, readonly RunState[]> = {
  queued: ["preparing", "cancelled"],
  preparing: ["running", "failed", "cancelled", "interrupted"],
  running: ["collecting", "failed", "cancelled", "interrupted", "blocked"],
  collecting: ["completed", "failed", "cancelled", "interrupted"],
  completed: [],
  blocked: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

export function canTransition(from: RunState, to: RunState): boolean {
  if (from === to) return true;
  return TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  readonly code = "conflict";
  constructor(
    public readonly from: RunState,
    public readonly to: RunState,
  ) {
    super(`Invalid run state transition: ${from} -> ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export function assertTransition(from: RunState, to: RunState): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export interface RunInvariantInput {
  state: RunState;
  verdict: Verdict | null;
  stopReason: StopReason | null;
  /** Optional for backward compatibility with legacy persisted runs. */
  goalVerification?: GoalVerification | null;
}

const NON_PASS_STOP_REASONS: ReadonlySet<StopReason> = new Set([
  "harness_error",
  "unsafe_navigation",
  "target_unreachable",
  "worker_lost",
  "user_cancel",
  "stuck_limit",
  "exploration_completed",
  "cost_limit",
  "replay_diverged",
  "restore_mismatch",
]);

/**
 * Verdict / stopReason invariants:
 * - terminal runs must carry a stopReason
 * - completed/blocked/failed must carry a verdict
 * - errors/cancel/lost/stuck can never be `passed`
 */
export function validateRunInvariant(run: RunInvariantInput): string | null {
  if (!isTerminalState(run.state)) {
    if (run.verdict !== null) return "non-terminal run must not have a verdict";
    if (run.stopReason !== null) return "non-terminal run must not have a stopReason";
    return null;
  }
  if (run.stopReason === null) return "terminal run requires stopReason";
  if (
    (run.state === "completed" || run.state === "blocked" || run.state === "failed") &&
    run.verdict === null
  ) {
    return `terminal state ${run.state} requires a verdict`;
  }
  if (run.verdict === "passed") {
    if (run.state !== "completed") return "only completed runs may be passed";
    if (NON_PASS_STOP_REASONS.has(run.stopReason)) {
      return `stopReason ${run.stopReason} cannot yield passed`;
    }
  }
  if (run.state !== "completed" && run.verdict === "passed") {
    return `state ${run.state} cannot be passed`;
  }
  if (run.state === "blocked" && run.verdict === "failed") {
    return "blocked state must not be marked failed";
  }
  if (run.verdict === "passed" && run.goalVerification === "verified_fail") {
    return "a failed goal verifier cannot yield passed";
  }
  if (run.verdict === "passed" && run.goalVerification === "not_verified") {
    return "an unverified terminal goal cannot yield passed";
  }
  return null;
}

export function assertRunInvariant(run: RunInvariantInput): void {
  const err = validateRunInvariant(run);
  if (err) throw new Error(`Run invariant violated: ${err}`);
}
