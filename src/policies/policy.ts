import type { MapAdvisory } from "../intelligence/runtime.js";
import type { ActionSpec } from "../contracts/action.js";
import type { ActionOutcome } from "../contracts/action-outcome.js";
import type { ObservedState } from "./observed-state.js";
import type {
  Confidence,
  FindingCategory,
  FindingClass,
  Severity,
} from "../contracts/finding.js";
import type { ObservationMode, Scenario } from "../contracts/manifest.js";
import type { Observation, Postcondition } from "../contracts/observation.js";
import type { ModelBudgetGate } from "./providers/provider.js";

export interface PlannedAction {
  spec: ActionSpec;
  postcondition?: Postcondition;
  /** Exported-route metadata: whether the recorded action changed the frame. */
  expectedVisualChange?: boolean;
  /** Reload the page (preserving browser storage) before this recorded step. */
  reloadBefore?: boolean;
  /** Recorded offsets from the segment's first observation for virtual-clock replay. */
  recordedTiming?: { startMs: number; endMs: number };
  description?: string;
  /** Request full-resolution PNG for this action's post-observation. */
  screenshot?: boolean;
}

export interface ProposedFinding {
  class: FindingClass;
  severity: Severity;
  confidence: Confidence;
  category: FindingCategory;
  title: string;
  description: string;
  evidenceIds?: string[];
  reproduction?: string;
  /** Distinguishes model-proposed findings from fixture self-reports. */
  origin?: "model" | "fixture";
  expected?: string;
  observed?: string;
  observationId?: string;
}

export interface PolicyMemory {
  goal: string;
  currentScreen: string;
  knownControls: string[];
  /** Last 5 step descriptions. */
  lastSteps: string[];
  learnedMechanics?: string;
  levelStrategy?: string;
  levelProgress?: string;
  observedState?: ObservedState;
  observedSceneKey?: string;
  observedScopeKey?: string;
  progressHypothesis?: { observationId: string; text: string };
  observedEffects?: string[];
  retryEvidence?: string[];
  lastOutcome?: ActionOutcome & { observationId: string };
  failedMoves?: string[];
  findings: string[];
  stepIndex: number;
  lastActionSignature: string | null;
}

export interface ActionResultInfo {
  actionSignature: string;
  description: string;
  dispatched: boolean;
  postconditionOk: boolean | null;
  postconditionDetail: string | null;
  observationBefore: string;
  observationAfter: string | null;
  visualChanged: boolean;
  outcome?: ActionOutcome;
}

export interface ModelUsage {
  modelCalls?: number;
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number | null;
  /** Serialized request payload bytes (including inline image data), when known. */
  inputBytes?: number;
  /** Distinguishes provider-reported (actual) vs price-derived (estimate) vs unknown cost. */
  costKind?: "actual" | "estimate" | "unknown" | "zero";
  /** Provider already settled this decision's attempt cost in the run BudgetTracker. */
  budgetSettled?: boolean;
}

export interface PolicyDecision {
  plan: PlannedAction[];
  done?: boolean;
  /** Advisory stagnation/recovery signal, not a terminal decision. */
  stuck?: boolean;
  note?: string;
  source: string;
  confidence?: number;
  findings?: ProposedFinding[];
  modelUsage?: ModelUsage;
  modelRole?: "primary" | "helper";
  escalationReason?: string;
  decisionOutcome?: "action" | "invalid_output" | "low_confidence" | "empty_plan" | "wait" | "done" | "advice" | "no_advice" | "helper_error";
  helperError?: string;
  /** An advisory model turn is accounted for but never dispatches browser input. */
  advisoryOnly?: boolean;
  mapCandidateId?: string;
  boardObservation?: unknown;
  screenEvent?: "deadlock" | "level_failed" | "out_of_lives" | "side_mode" | "level_complete";
}

export interface PolicyContext {
  runId: string;
  runDir: string;
  scenario: Scenario;
  goal: string;
  allowReload: boolean;
  observation: Observation;
  memory: PolicyMemory;
  stepIndex: number;
  remainingActions: number;
  maxActions: number;
  observationMode?: ObservationMode;
  /** Ephemeral model-sized current frame data URL (present even when disk dedup dropped the frame). */
  currentFrameDataUrl?: string | null;
  /** Lazily encode a higher-quality JPEG from the current native-size frame. */
  recoveryFrameDataUrl?: () => string | null;
  /** Legacy in-memory fallback, when supplied by an older caller. */
  fullFrameDataUrl?: string | null;
  /** Global model budget gate forwarded to providers. */
  modelBudget?: ModelBudgetGate;
  projectAnalysisSummary?: string;
  gameGuide?: string | null;
  extraInstruction?: string | null;
  mapAdvisory?: MapAdvisory;
  branchStrategy?: "safe"|"creative"|"learned";
}

export interface PlayPolicy {
  readonly name: string;
  readonly wantsImage?: boolean;
  decide(ctx: PolicyContext, signal?: AbortSignal): Promise<PolicyDecision>;
  onActionResult?(result: ActionResultInfo, ctx: PolicyContext): void;
}

export function emptyMemory(goal: string): PolicyMemory {
  return {
    goal,
    currentScreen: "",
    knownControls: [],
    lastSteps: [],
    findings: [],
    stepIndex: 0,
    lastActionSignature: null,
  };
}
