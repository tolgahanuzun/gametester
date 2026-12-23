import type {
  Manifest,
  Preset,
  Profile,
  RouteStep,
  Scenario,
  Target,
} from "./manifest.js";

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
  /** SHA-256 of the route file bytes (or canonical inline steps JSON). */
  routeHash: string | null;
  /** Scenario permissions frozen at start_run. */
  permissions: { allowReload: boolean };
  /** static-dir build manifest digest at start_run (null for URL targets). */
  buildDigest: string | null;
  /** Project build version captured at start_run, when the project has recorded builds. */
  buildVersion?: number;
  buildLabel?: string;
  /** Previous runId whose local browser storageState should be restored when resuming. */
  resumeFromRunId?: string;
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
