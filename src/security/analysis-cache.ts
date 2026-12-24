import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../util/atomic-file.js";

/** Bump when the analysis prompt or output schema changes so old cache entries miss. */
export const ANALYSIS_PROMPT_REVISION = "analysis-2026-12-24.v1";
export const ANALYSIS_SCHEMA_REVISION = "GameAnalysis.v1";
/** Mutable URL targets cache for at most 24 hours unless explicitly refreshed. */
export const URL_ANALYSIS_TTL_MS = 24 * 60 * 60 * 1000;

export interface AnalysisCacheIdentityInput {
  projectId: string;
  targetType: string;
  /** Immutable identity for static builds (build digest) or target URL origin/path identity. */
  targetIdentity: string;
  /** Content identity for mutable URLs (hash of captured page/screenshot) or build digest. */
  contentDigest: string | null;
  analyzer: "api" | "pi" | "omp";
  provider: string;
  model: string;
  baseUrl: string;
  language: "tr" | "en";
  contextSize: number | null;
  inputPrice: number | null;
  outputPrice: number | null;
  cacheReadPrice: number | null;
  timeoutMs: number;
  maxRetries: number;
  externalTransferConsent: boolean;
}

export interface AnalysisCacheIdentity {
  version: 1;
  projectId: string;
  targetType: string;
  targetIdentity: string;
  contentDigest: string | null;
  analyzer: "api" | "pi" | "omp";
  provider: string;
  model: string;
  endpointOrigin: string;
  configHash: string;
  language: string;
  promptRevision: string;
  schemaRevision: string;
  externalTransferConsent: boolean;
}

export interface AnalysisCacheEntry {
  version: 1;
  key: string;
  identity: AnalysisCacheIdentity;
  savedAt: string;
  /** null for immutable build identities; ISO timestamp for mutable URLs. */
  expiresAt: string | null;
  result: {
    engine: "api" | "pi" | "omp";
    ok: true;
    language: "tr" | "en";
    screenshotDataUrl: string;
    analysis: unknown;
  };
}

const AnalysisCacheEntrySchema = z
  .object({
    version: z.literal(1),
    key: z.string().length(64),
    identity: z
      .object({
        version: z.literal(1),
        projectId: z.string(),
        targetType: z.string(),
        targetIdentity: z.string(),
        contentDigest: z.string().nullable(),
        analyzer: z.enum(["api", "pi", "omp"]),
        provider: z.string(),
        model: z.string(),
        endpointOrigin: z.string(),
        configHash: z.string(),
        language: z.string(),
        promptRevision: z.string(),
        schemaRevision: z.string(),
        externalTransferConsent: z.boolean(),
      })
      .strict(),
    savedAt: z.string(),
    expiresAt: z.string().nullable(),
    result: z
      .object({
        engine: z.enum(["api", "pi", "omp"]),
        ok: z.literal(true),
        language: z.enum(["tr", "en"]),
        screenshotDataUrl: z.string(),
        analysis: z.unknown(),
      })
      .strict(),
  })
  .strict();

function endpointOriginOf(raw: string): string {
  if (!raw) return "";
  try {
    return new URL(raw).origin;
  } catch {
    return "";
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

/** Compute a cache key from immutable build/content + analyzer/config/prompt/consent identity. */
export function computeAnalysisCacheKey(input: AnalysisCacheIdentityInput): {
  key: string;
  identity: AnalysisCacheIdentity;
} {
  const configHash = crypto
    .createHash("sha256")
    .update(stableStringify({
      provider: input.provider,
      model: input.model,
      baseUrl: input.baseUrl.replace(/\/+$/, ""),
      language: input.language,
      contextSize: input.contextSize,
      inputPrice: input.inputPrice,
      outputPrice: input.outputPrice,
      cacheReadPrice: input.cacheReadPrice,
      timeoutMs: input.timeoutMs,
      maxRetries: input.maxRetries,
      externalTransferConsent: input.externalTransferConsent,
    }))
    .digest("hex");
  const identity: AnalysisCacheIdentity = {
    version: 1,
    projectId: input.projectId,
    targetType: input.targetType,
    // Never cache cross-project: projectId is part of the key.
    targetIdentity: input.targetIdentity,
    contentDigest: input.contentDigest,
    analyzer: input.analyzer,
    provider: input.provider,
    model: input.model,
    endpointOrigin: endpointOriginOf(input.baseUrl),
    configHash,
    language: input.language,
    promptRevision: ANALYSIS_PROMPT_REVISION,
    schemaRevision: ANALYSIS_SCHEMA_REVISION,
    externalTransferConsent: input.externalTransferConsent,
  };
  const key = crypto.createHash("sha256").update(stableStringify(identity)).digest("hex");
  return { key, identity };
}

export function analysisCachePath(dataDir: string, projectId: string): string {
  return path.join(dataDir, "projects", `${projectId}.analysis-cache.json`);
}

export function readAnalysisCache(
  dataDir: string,
  projectId: string,
): { entry: AnalysisCacheEntry | null; corrupt: boolean } {
  const file = analysisCachePath(dataDir, projectId);
  if (!fs.existsSync(file)) return { entry: null, corrupt: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    const validated = AnalysisCacheEntrySchema.safeParse(parsed);
    if (!validated.success) return { entry: null, corrupt: true };
    return { entry: validated.data as AnalysisCacheEntry, corrupt: false };
  } catch {
    return { entry: null, corrupt: true };
  }
}

export function writeAnalysisCache(
  dataDir: string,
  projectId: string,
  entry: AnalysisCacheEntry,
): void {
  const file = analysisCachePath(dataDir, projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(entry, null, 2));
}

export type AnalysisCacheState = "hit" | "miss" | "stale" | "expired" | "corrupt" | "refresh";

export function evaluateAnalysisCache(
  entry: AnalysisCacheEntry | null,
  key: string,
  nowMs: number = Date.now(),
  corrupt = false,
): AnalysisCacheState {
  if (corrupt) return "corrupt";
  if (!entry) return "miss";
  if (entry.key !== key) return "stale";
  if (entry.expiresAt) {
    const expires = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expires) || expires <= nowMs) return "expired";
  }
  return "hit";
}

/** Backfill compatibility when only legacy project analysis (no cache entry) exists. */
export function legacyAnalysisExists(dataDir: string, projectId: string): boolean {
  return fs.existsSync(path.join(dataDir, "projects", `${projectId}.analysis.json`));
}
