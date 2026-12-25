import type { ActionSpec } from "../../contracts/action.js";
import type { Observation, Postcondition } from "../../contracts/observation.js";
import type { PolicyMemory } from "../policy.js";

export interface ModelBudgetGate {
  /**
   * Checks the global model budget and records one real request attempt
   * atomically. Under a hard cost cap the argument is the maximum request cost
   * reserved before the fetch; the grant echoes the reserved amount.
   */
  consumeAttempt(maximumCostUsd?: number):
    | { ok: true; reservedCostUsd?: number; attemptId?: string }
    | { ok: false; reason: "budget_limit" | "time_limit" | "cost_limit"; detail: string };
  /**
   * Settles one reserved attempt exactly once. `actualCostUsd` is the reported
   * cost, or null/undefined when usage is missing/unreliable (never assume $0).
   */
  settleAttempt?(reservedCostUsd: number | undefined, actualCostUsd: number | null | undefined, attemptId?: string): void;
}

import type { MapAdvisory } from "../../intelligence/runtime.js";

export interface BoundedObservationContext {
  runId: string;
  goal: string;
  stepIndex: number;
  maxSteps: number;
  allowReload: boolean;
  allowedActions: string[];
  /** Untrusted observation. Strings are wrapped as <UNTRUSTED_GAME_OBSERVATION>. */
  observation: {
    observationId: string;
    seq: number;
    url: string;
    title: string;
    textSummary: string;
    probe: unknown;
    viewportCss: { width: number; height: number };
  };
  memory: Pick<PolicyMemory, "currentScreen" | "knownControls" | "lastSteps" | "findings"> & Partial<Pick<PolicyMemory, "learnedMechanics" | "levelStrategy" | "levelProgress" | "failedMoves" | "observedState" | "progressHypothesis" | "retryEvidence" | "observedEffects">>;
  screenshotDataUrl: string | null;
  recentScreenshots?: string[];
  projectAnalysisSummary?: string;
  gameGuide?: string | null;
  extraInstruction?: string | null;
  recoveryReason?: string;
  helperAdvice?: string;
  advisoryOnly?: boolean;
  mapAdvisory?: MapAdvisory;
  branchStrategy?: "safe"|"creative"|"learned";
  /** Source text is allowed only for the explicit user-requested guide draft. */
  guideEvidence?: string;
  /** Global budget gate; providers must call consumeAttempt() before every HTTP request. */
  modelBudget?: ModelBudgetGate;
}

export interface ModelPlannedAction {
  action: ActionSpec;
  description?: string;
  /** Optional host-verifiable guard for guarded multi-action exploration sequences. */
  postcondition?: Postcondition;
}

export interface ModelProposedFinding {
  severity: "P0" | "P1" | "P2" | "P3";
  confidence?: "high" | "medium" | "low";
  title: string;
  expected?: string;
  observed?: string;
  observationId?: string;
  evidenceIds?: string[];
}

export interface ModelDecision {
  plan: ModelPlannedAction[];
  done?: boolean;
  note?: string;
  confidence?: number;
  invalidOutput?: boolean;
  mapCandidateId?: string;
  boardObservation?: unknown;
  /** Optional structured game-agnostic visual event reported by the model. */
  screenEvent?: "deadlock" | "level_failed" | "out_of_lives" | "side_mode" | "level_complete";
  /** Safe host-side diagnostic for an optional helper failure. */
  advisoryError?: string;
  proposedFindings?: ModelProposedFinding[];
  memoryUpdate?: { learnedMechanics?: string; levelStrategy?: string; levelProgress?: string };
  usage?: {
    modelCalls?: number;
    promptTokens?: number;
    completionTokens?: number;
    cacheReadTokens?: number;
    costUsd?: number | null;
    /** Serialized request payload bytes (including inline image data), when known. */
    inputBytes?: number;
    /** Distinguishes provider-reported (actual) vs price-derived (estimate) vs unknown cost. */
    costKind?: "actual" | "estimate" | "unknown" | "zero";
    /**
     * True when the provider already settled this attempt's cost directly with
     * the budget gate; the runner must not record the cost a second time.
     */
    budgetSettled?: boolean;
  };
}

export interface ModelProvider {
  readonly name: string;
  readonly wantsImage?: boolean;
  /** True only for deterministic offline CI/fixture providers (never a real model). */
  readonly fixtureProvider?: boolean;
  decide(input: BoundedObservationContext, signal?: AbortSignal): Promise<ModelDecision>;
  /** Optional cleanup for providers that own a persistent process. */
  dispose?(): void | Promise<void>;
}

export class ProviderError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly retryAfterMs: number | null;
  constructor(message: string, opts: { code?: string; status?: number | null; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = "ProviderError";
    this.code = opts.code ?? "provider_error";
    this.status = opts.status ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}
