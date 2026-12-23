import type { ActionSpec } from "../../contracts/action.js";
import type { Observation } from "../../contracts/observation.js";
import type { PolicyMemory } from "../policy.js";

export interface ModelBudgetGate {
  /** Checks the global model budget and records one real HTTP attempt atomically. */
  consumeAttempt():
    | { ok: true }
    | { ok: false; reason: "budget_limit" | "time_limit"; detail: string };
}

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
  memory: Pick<PolicyMemory, "currentScreen" | "knownControls" | "lastSteps" | "findings"> & Partial<Pick<PolicyMemory, "learnedMechanics" | "levelStrategy" | "levelProgress" | "failedMoves">>;
  screenshotDataUrl: string | null;
  recentScreenshots?: string[];
  projectAnalysisSummary?: string;
  /** Global budget gate; providers must call consumeAttempt() before every HTTP request. */
  modelBudget?: ModelBudgetGate;
}

export interface ModelPlannedAction {
  action: ActionSpec;
  description?: string;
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
  proposedFindings?: ModelProposedFinding[];
  memoryUpdate?: { learnedMechanics?: string; levelStrategy?: string; levelProgress?: string };
  usage?: {
    modelCalls?: number;
    promptTokens?: number;
    completionTokens?: number;
    cacheReadTokens?: number;
    costUsd?: number | null;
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
