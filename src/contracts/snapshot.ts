import type { FrozenIntelligence } from "../intelligence/runtime.js";
import type { ThinkingLevel } from "./thinking.js";
import type {
  Manifest,
  Preset,
  Profile,
  RouteStep,
  RouteStartState,
  RouteSessionClock,
  Scenario,
  Target,
} from "./manifest.js";

/**
 * Effective model configuration frozen at enqueue time. Raw secrets are never
 * stored here: only the secret-store reference (`secretRef`) is recorded, and
 * the secret is resolved at execution time against the same identity. Missing
 * or revoked credentials fail explicitly instead of falling back to another
 * provider or the mutable Studio defaults.
 */
export interface FrozenModelConfig {
  provider: "fake" | "openai-compat" | "omp";
  model: string;
  baseUrl: string;
  allowExternalModel: boolean;
  /** External transfer consent resolved at enqueue. */
  externalTransferConsent: boolean;
  language: "tr" | "en";
  timeoutMs: number;
  maxRetries: number;
  maxRetryDelayMs: number;
  contextSize: number | null;
  inputPrice: number | null;
  outputPrice: number | null;
  cacheReadPrice: number | null;
  /** Secret-store reference only; never the secret value. */
  secretRef: string | null;
  /**
   * Domain-separated SHA-256 fingerprint of the credential value frozen at
   * enqueue. Never the raw secret. Execution fails closed if the referenced
   * secret/env value is missing, rotated or otherwise differs.
   */
  credentialFingerprint?: string | null;
  /** Environment variable name for manifest-declared credentials (never a value). */
  apiKeyEnv: string | null;
  /** Provider effort frozen at enqueue; null means provider default. */
  thinkingLevel?: ThinkingLevel | null;
  connectionId: string | null;
  profileId: string | null;
  analysisEngine: "api" | "pi" | "omp";
  source: "manifest" | "studio" | "default";
}

/**
 * Immutable run snapshot captured at start_run time. Workers and crash
 * recovery execute only from this snapshot; later registry changes affect
 * only newly created runs.
 */
export interface RunSnapshot {
  version: 1;
  projectId: string;
  manifest: Manifest;
  manifestHash: string;
  target: Target;
  scenario: Scenario;
  profile: Profile;
  preset: Preset;
  /** Resolved route steps (inline steps or parsed route file), frozen at start_run. */
  routeSteps: RouteStep[] | null;
  /** Initial state metadata exported with a recorded route; null for manual routes. */
  routeStartState?: RouteStartState | null;
  /** Step indexes that started a resumed page session (replay reloads before them). */
  routeSessionBoundaries?: number[] | null;
  routeSessionClocks?: RouteSessionClock[] | null;
  /** Frozen analysis-cache identity at enqueue (null when no valid cache existed). */
  analysisCacheKey?: string | null;
  /** SHA-256 of the route file bytes (or canonical inline steps JSON). */
  routeHash: string | null;
  /** Scenario permissions frozen at start_run. */
  permissions: { allowReload: boolean };
  /** static-dir build manifest digest at start_run (null for URL targets). */
  buildDigest: string | null;
  /** Project build version captured at start_run, when the project has recorded builds. */
  buildVersion?: number;
  buildLabel?: string;
  /** Name and version of the saved test plan that queued this run, when applicable. */
  testPlan?: { name: string; version: number };
  /** Previous runId whose local browser storageState should be restored when resuming. */
  resumeFromRunId?: string;
  /**
   * Effective model/provider/pricing/consent configuration frozen at enqueue.
   * Optional for backward compatibility with run snapshots captured before
   * this field existed; legacy snapshots never re-resolve mutable Studio
   * settings at execution time.
   */
  modelConfig?: FrozenModelConfig;
  helperModelConfig?: FrozenModelConfig | null;
  gameGuide?: string | null;
  extraInstruction?: string | null;
  intelligence?: FrozenIntelligence;
  createdAt: string;
}

export const RUN_SNAPSHOT_VERSION = 1 as const;

export function isRunSnapshot(value: unknown): value is RunSnapshot {
  if (value === null || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    rec["version"] === RUN_SNAPSHOT_VERSION &&
    typeof rec["projectId"] === "string" &&
    typeof rec["manifest"] === "object" &&
    rec["manifest"] !== null &&
    typeof rec["scenario"] === "object" &&
    rec["scenario"] !== null &&
    typeof rec["target"] === "object" &&
    rec["target"] !== null &&
    typeof rec["profile"] === "object" &&
    rec["profile"] !== null &&
    typeof rec["preset"] === "object" &&
    rec["preset"] !== null
  );
}
