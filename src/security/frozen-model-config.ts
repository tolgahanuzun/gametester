import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentConfigValue } from "../contracts/agent-config.js";
import type { Manifest } from "../contracts/manifest.js";
import type { FrozenModelConfig } from "../contracts/snapshot.js";
import {
  loadAgentConfig,
  resolveEffectiveAgentConfig,
  type EffectiveAgentConfig,
} from "./agent-config-store.js";
import { SecretStore, secretRefForConnection } from "./secret-store.js";

const CREDENTIAL_FINGERPRINT_DOMAIN = "gametester-credential-v1\0";

export class FrozenConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FrozenConfigError";
    this.code = code;
  }
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeEndpoint(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\/+$/, "");
}

/**
 * Domain-separated SHA-256 fingerprint of a credential value. Raw secrets are
 * never persisted in frozen model configs or snapshots; only this digest is.
 */
export function credentialFingerprint(value: string): string;
export function credentialFingerprint(value: null | undefined): null;
export function credentialFingerprint(value: string | null | undefined): string | null;
export function credentialFingerprint(value: string | null | undefined): string | null {
  if (value === undefined || value === null || value === "") return null;
  return createHash("sha256")
    .update(CREDENTIAL_FINGERPRINT_DOMAIN, "utf8")
    .update(value, "utf8")
    .digest("hex");
}

/**
 * Read the credential value for a frozen Studio secret reference. Falls back
 * to the hydrated config value only when it belongs to the same reference
 * (legacy plaintext migration), never to an unrelated profile/connection key.
 */
function studioSecretValue(
  studio: EffectiveAgentConfig | undefined,
  dataDir: string,
  secretRef: string | null,
  connectionId: string | null,
): string | undefined {
  if (!studio || !secretRef) return undefined;
  const stored = new SecretStore(dataDir).get(secretRef);
  if (stored) return stored;
  if (connectionId) {
    const connection = studio.connections?.find((c) => c.id === connectionId);
    const connectionRef = connection
      ? (connection.secretRef ?? secretRefForConnection(connection.id))
      : undefined;
    if (connection && connectionRef === secretRef && connection.apiKey) return connection.apiKey;
  }
  if ((studio.secretRef ?? null) === secretRef && studio.apiKey) return studio.apiKey;
  return undefined;
}

function studioConfigAt(dataDir: string): EffectiveAgentConfig | undefined {
  const file = path.join(dataDir, "agent-config.json");
  if (!fs.existsSync(file)) return undefined;
  return resolveEffectiveAgentConfig(loadAgentConfig(file, dataDir), undefined, dataDir);
}

function defaultFrozen(language: "tr" | "en", source: FrozenModelConfig["source"]): FrozenModelConfig {
  return {
    provider: "fake",
    model: "",
    baseUrl: "",
    allowExternalModel: false,
    externalTransferConsent: false,
    language,
    timeoutMs: 90000,
    maxRetries: 2,
    maxRetryDelayMs: 5000,
    contextSize: null,
    inputPrice: null,
    outputPrice: null,
    cacheReadPrice: null,
    secretRef: null,
    credentialFingerprint: null,
    apiKeyEnv: null,
    thinkingLevel: null,
    connectionId: null,
    profileId: null,
    analysisEngine: "api",
    source,
  };
}

/**
 * Resolve and freeze the effective model/provider/pricing/consent selection at
 * enqueue time. Studio defaults are read once here; workers never re-read the
 * mutable Studio config. Secrets are never copied into the frozen snapshot.
 *
 * Explicit `manifest.model` selections are authoritative and never switch to
 * a different provider based on Studio state.
 */
export function freezeModelConfig(manifest: Manifest, dataDir: string): FrozenModelConfig {
  const studio = studioConfigAt(dataDir);
  const language = studio?.language ?? "tr";
  const explicit = manifest.model;
  if (!explicit) {
    if (!studio) return defaultFrozen(language, "default");
    const connectionId = studio.resolvedConnectionId ?? studio.activeConnectionId ?? null;
    const profileId = studio.resolvedProfileId ?? studio.activeProfileId ?? null;
    const connection = connectionId
      ? studio.connections?.find((c) => c.id === connectionId)
      : undefined;
    const secretRef = connection
      ? (connection.secretRef ?? secretRefForConnection(connection.id))
      : (studio.secretRef ?? null);
    const isFake = studio.provider === "fake";
    const secretValue = isFake ? undefined : studioSecretValue(studio, dataDir, secretRef, connectionId);
    return {
      provider: studio.provider,
      model: studio.model,
      baseUrl: studio.baseUrl,
      allowExternalModel: studio.allowExternalModel,
      externalTransferConsent: studio.allowExternalModel,
      language: studio.language,
      timeoutMs: studio.timeoutMs ?? 90000,
      maxRetries: studio.maxRetries ?? 2,
      maxRetryDelayMs: 5000,
      contextSize: numOrNull(studio.contextSize),
      inputPrice: numOrNull(studio.inputPrice),
      outputPrice: numOrNull(studio.outputPrice),
      cacheReadPrice: numOrNull(studio.cacheReadPrice),
      secretRef: isFake ? null : secretRef,
      credentialFingerprint: isFake ? null : credentialFingerprint(secretValue),
      apiKeyEnv: null,
      thinkingLevel: null,
      connectionId: isFake ? null : connectionId,
      profileId: isFake ? null : profileId,
      analysisEngine: studio.analysisEngine,
      source: "studio",
    };
  }
  if (explicit.provider === "fake") {
    return {
      ...defaultFrozen(language, "manifest"),
      language,
      timeoutMs: explicit.timeoutMs,
      maxRetries: explicit.maxRetries,
      maxRetryDelayMs: explicit.maxRetryDelayMs,
      analysisEngine: studio?.analysisEngine ?? "api",
    };
  }
  if (explicit.provider === "openai-compat") {
    // Explicit manifest endpoint/model/consent stay authoritative. Studio
    // pricing/context are copied only when Studio is the same provider/model
    // and normalized endpoint and the manifest selection does not declare an
    // unverifiable apiKeyEnv account. Studio secret/connection/profile are
    // never borrowed.
    const sameAsStudio =
      studio?.provider === "openai-compat" &&
      !!explicit.model &&
      studio.model === explicit.model &&
      !!explicit.baseUrl &&
      normalizeEndpoint(studio.baseUrl) === normalizeEndpoint(explicit.baseUrl) &&
      !explicit.apiKeyEnv;
    const apiKeyEnv = explicit.apiKeyEnv ?? null;
    return {
      provider: "openai-compat",
      model: explicit.model ?? "",
      baseUrl: explicit.baseUrl ?? "",
      allowExternalModel: explicit.allowExternalModel,
      externalTransferConsent: explicit.allowExternalModel,
      language,
      timeoutMs: explicit.timeoutMs,
      maxRetries: explicit.maxRetries,
      maxRetryDelayMs: explicit.maxRetryDelayMs,
      contextSize: sameAsStudio ? numOrNull(studio?.contextSize) : null,
      inputPrice: sameAsStudio ? numOrNull(studio?.inputPrice) : null,
      outputPrice: sameAsStudio ? numOrNull(studio?.outputPrice) : null,
      cacheReadPrice: sameAsStudio ? numOrNull(studio?.cacheReadPrice) : null,
      secretRef: null,
      credentialFingerprint: apiKeyEnv
        ? credentialFingerprint(process.env[apiKeyEnv]?.trim())
        : null,
      apiKeyEnv,
      thinkingLevel: null,
      connectionId: null,
      profileId: null,
      analysisEngine: studio?.analysisEngine ?? "api",
      source: "manifest",
    };
  }
  // Explicit OMP selection: borrow Studio OMP profile/connection details only
  // when Studio is also configured for OMP and the manifest's provided
  // endpoint/model match Studio (omitted fields may be inherited). Consent is
  // always the manifest's own allowExternalModel, never Studio's.
  const ompStudio = studio?.provider === "omp" ? studio : undefined;
  const borrowOmpStudio =
    ompStudio !== undefined &&
    (explicit.baseUrl === undefined ||
      normalizeEndpoint(explicit.baseUrl) === normalizeEndpoint(ompStudio.baseUrl)) &&
    (explicit.model === undefined || explicit.model === ompStudio.model);
  const apiKeyEnv = explicit.apiKeyEnv ?? null;
  const usesExplicitEnv = apiKeyEnv !== null;
  const connectionId = borrowOmpStudio && !usesExplicitEnv
    ? (ompStudio.resolvedConnectionId ?? ompStudio.activeConnectionId ?? null)
    : null;
  const connection = connectionId
    ? ompStudio?.connections?.find((c) => c.id === connectionId)
    : undefined;
  const secretRef = borrowOmpStudio && !usesExplicitEnv
    ? (connection
        ? (connection.secretRef ?? secretRefForConnection(connection.id))
        : (ompStudio.secretRef ?? null))
    : null;
  const secretValue = borrowOmpStudio && !usesExplicitEnv
    ? studioSecretValue(ompStudio, dataDir, secretRef, connectionId)
    : undefined;
  return {
    provider: "omp",
    model: borrowOmpStudio ? (explicit.model ?? ompStudio.model) : (explicit.model ?? ""),
    baseUrl: borrowOmpStudio ? ompStudio.baseUrl : (explicit.baseUrl ?? ""),
    allowExternalModel: explicit.allowExternalModel,
    externalTransferConsent: explicit.allowExternalModel,
    language: borrowOmpStudio ? ompStudio.language : language,
    timeoutMs: explicit.timeoutMs,
    maxRetries: explicit.maxRetries,
    maxRetryDelayMs: explicit.maxRetryDelayMs,
    contextSize: borrowOmpStudio ? numOrNull(ompStudio.contextSize) : null,
    inputPrice: borrowOmpStudio ? numOrNull(ompStudio.inputPrice) : null,
    outputPrice: borrowOmpStudio ? numOrNull(ompStudio.outputPrice) : null,
    cacheReadPrice: borrowOmpStudio ? numOrNull(ompStudio.cacheReadPrice) : null,
    secretRef,
    credentialFingerprint: usesExplicitEnv
      ? credentialFingerprint(process.env[apiKeyEnv]?.trim())
      : credentialFingerprint(secretValue),
    apiKeyEnv,
    thinkingLevel: null,
    connectionId,
    profileId: borrowOmpStudio && !usesExplicitEnv
      ? (ompStudio.resolvedProfileId ?? ompStudio.activeProfileId ?? null)
      : null,
    analysisEngine: "omp",
    source: "manifest",
  };
}

/**
 * Legacy snapshot compatibility: snapshots captured before `modelConfig`
 * existed derive an effective configuration from their frozen manifest model
 * only (never from the current mutable Studio config). Missing model fields
 * resolve to the deterministic fake provider rather than a paid default.
 */
export function frozenConfigFromSnapshot(
  manifest: Manifest,
  modelConfig: FrozenModelConfig | undefined,
): FrozenModelConfig {
  if (modelConfig) {
    // Legacy snapshots captured before credential fingerprints existed stay
    // unverifiable (null) so execution fails closed instead of trusting a
    // mutable credential under the old reference.
    return { ...modelConfig, credentialFingerprint: modelConfig.credentialFingerprint ?? null };
  }
  const explicit = manifest.model;
  if (!explicit) return defaultFrozen("tr", "default");
  return {
    provider: explicit.provider,
    model: explicit.model ?? "",
    baseUrl: explicit.baseUrl ?? "",
    allowExternalModel: explicit.allowExternalModel,
    externalTransferConsent: explicit.allowExternalModel,
    language: "tr",
    timeoutMs: explicit.timeoutMs,
    maxRetries: explicit.maxRetries,
    maxRetryDelayMs: explicit.maxRetryDelayMs,
    contextSize: null,
    inputPrice: null,
    outputPrice: null,
    cacheReadPrice: null,
    secretRef: null,
    credentialFingerprint: null,
    apiKeyEnv: explicit.apiKeyEnv ?? null,
    thinkingLevel: null,
    connectionId: null,
    profileId: null,
    analysisEngine: explicit.provider === "omp" ? "omp" : "api",
    source: "manifest",
  };
}

/**
 * Resolve credentials against the frozen identity at execution time. Fails
 * explicitly when a declared secret/env credential was removed or revoke; it
 * never falls back to another provider or to the mutable Studio selection.
 */
export function resolveFrozenCredentials(
  frozen: FrozenModelConfig,
  dataDir: string,
): { apiKey: string | undefined } {
  let apiKey: string | undefined;
  if (frozen.secretRef) {
    const value = new SecretStore(dataDir).get(frozen.secretRef);
    if (!value) {
      throw new FrozenConfigError(
        "credential_missing",
        `Frozen provider ${frozen.provider} references a credential (${frozen.secretRef}) that is no longer available`,
      );
    }
    if (!frozen.credentialFingerprint) {
      throw new FrozenConfigError(
        "credential_unverified",
        `Frozen provider ${frozen.provider} references credential (${frozen.secretRef}) without a frozen fingerprint; the run cannot be verified`,
      );
    }
    if (credentialFingerprint(value) !== frozen.credentialFingerprint) {
      throw new FrozenConfigError(
        "credential_changed",
        `Frozen provider ${frozen.provider} credential (${frozen.secretRef}) changed since the run was queued`,
      );
    }
    apiKey = value;
  }
  if (frozen.apiKeyEnv) {
    const value = process.env[frozen.apiKeyEnv]?.trim();
    if (!value) {
      throw new FrozenConfigError(
        "credential_missing",
        `Frozen provider ${frozen.provider} requires environment variable ${frozen.apiKeyEnv}, which is not set`,
      );
    }
    if (!frozen.credentialFingerprint) {
      throw new FrozenConfigError(
        "credential_unverified",
        `Frozen provider ${frozen.provider} requires environment variable ${frozen.apiKeyEnv} without a frozen fingerprint; the run cannot be verified`,
      );
    }
    if (credentialFingerprint(value) !== frozen.credentialFingerprint) {
      throw new FrozenConfigError(
        "credential_changed",
        `Frozen provider ${frozen.provider} credential in environment variable ${frozen.apiKeyEnv} changed since the run was queued`,
      );
    }
    apiKey = value;
  }

  if (frozen.connectionId) {
    let config: AgentConfigValue;
    try {
      config = loadAgentConfig(path.join(dataDir, "agent-config.json"), dataDir);
    } catch {
      throw new FrozenConfigError(
        "connection_revoked",
        `Frozen connection ${frozen.connectionId} is no longer available: agent configuration could not be read`,
      );
    }
    const connection = config.connections?.find((c) => c.id === frozen.connectionId);
    if (!connection) {
      throw new FrozenConfigError(
        "connection_revoked",
        `Frozen connection ${frozen.connectionId} is no longer available`,
      );
    }
    if (
      frozen.baseUrl &&
      normalizeEndpoint(connection.baseUrl) !== normalizeEndpoint(frozen.baseUrl)
    ) {
      throw new FrozenConfigError(
        "connection_changed",
        `Frozen connection ${frozen.connectionId} endpoint changed since the run was queued`,
      );
    }
    const currentSecretRef = connection.secretRef ?? secretRefForConnection(connection.id);
    if (currentSecretRef !== (frozen.secretRef ?? null)) {
      throw new FrozenConfigError(
        "connection_changed",
        `Frozen connection ${frozen.connectionId} credential reference changed since the run was queued`,
      );
    }
    if (frozen.externalTransferConsent && connection.allowExternalModel === false) {
      throw new FrozenConfigError(
        "consent_revoked",
        `Frozen connection ${frozen.connectionId} external transfer consent was revoked`,
      );
    }
  } else if (frozen.source === "studio" && frozen.externalTransferConsent) {
    let config: AgentConfigValue | undefined;
    try {
      config = loadAgentConfig(path.join(dataDir, "agent-config.json"), dataDir);
    } catch {
      config = undefined;
    }
    if (!config || config.allowExternalModel === false) {
      throw new FrozenConfigError(
        "consent_revoked",
        "External model transfer consent was revoked since the run was queued",
      );
    }
  }
  return { apiKey };
}

/** Safe attribution record for persisted artifacts (never includes secrets). */
export function redactedModelAttribution(frozen: FrozenModelConfig): Record<string, unknown> {
  return {
    provider: frozen.provider,
    model: frozen.model || null,
    source: frozen.source,
    language: frozen.language,
    allowExternalModel: frozen.allowExternalModel,
    externalTransferConsent: frozen.externalTransferConsent,
    timeoutMs: frozen.timeoutMs,
    maxRetries: frozen.maxRetries,
    maxRetryDelayMs: frozen.maxRetryDelayMs,
    contextSize: frozen.contextSize,
    thinkingLevel: frozen.thinkingLevel ?? null,
    pricing: {
      inputPrice: frozen.inputPrice,
      outputPrice: frozen.outputPrice,
      cacheReadPrice: frozen.cacheReadPrice,
    },
    profileId: frozen.profileId,
    connectionId: frozen.connectionId,
    credentialFingerprint: frozen.credentialFingerprint ?? null,
  };
}
