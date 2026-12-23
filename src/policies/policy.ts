import type { ActionSpec } from "../contracts/action.js";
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
}

export interface ModelUsage {
  modelCalls?: number;
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number | null;
}

export interface PolicyDecision {
  plan: PlannedAction[];
  done?: boolean;
  stuck?: boolean;
  note?: string;
  source: string;
  confidence?: number;
  findings?: ProposedFinding[];
  modelUsage?: ModelUsage;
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
  /** Ephemeral current frame data URL (present even when disk dedup dropped the frame). */
  currentFrameDataUrl?: string | null;
  /** Global model budget gate forwarded to providers. */
  modelBudget?: ModelBudgetGate;
  projectAnalysisSummary?: string;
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
