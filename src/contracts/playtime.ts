import type { Preset } from "./manifest.js";

// Keep this self-contained so the offline client can use the same calculation.
export function scalePreset(preset: Preset, minutes?: number): Preset {
  if (minutes === undefined) return preset;
  // Extending playtime changes wall time (and bounded action/artifact capacity)
  // but never grants additional model decisions, provider attempts or spending.
  // Those remain exactly as configured in the preset.
  return {
    ...preset,
    maxWallMs: minutes * 60_000,
    maxActions: Math.max(preset.maxActions, minutes * 40),
    maxModelCalls: preset.maxModelCalls,
    ...(preset.maxModelAttempts !== undefined ? { maxModelAttempts: preset.maxModelAttempts } : {}),
    ...(preset.maxCostUsd !== undefined ? { maxCostUsd: preset.maxCostUsd } : {}),
    maxArtifactBytes: Math.max(preset.maxArtifactBytes, Math.min(500_000_000, minutes * 4_000_000)),
    maxIdleMs: Math.max(preset.maxIdleMs, 30_000),
  };
}
