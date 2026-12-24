import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANALYSIS_PROMPT_REVISION,
  ANALYSIS_SCHEMA_REVISION,
  URL_ANALYSIS_TTL_MS,
  analysisCachePath,
  computeAnalysisCacheKey,
  evaluateAnalysisCache,
  readAnalysisCache,
  writeAnalysisCache,
  type AnalysisCacheEntry,
  type AnalysisCacheIdentityInput,
} from "../../src/security/analysis-cache.js";
import { removeDir, tempDir } from "../helpers.js";

function baseInput(overrides: Partial<AnalysisCacheIdentityInput> = {}): AnalysisCacheIdentityInput {
  return {
    projectId: "proj-a",
    targetType: "static-dir",
    targetIdentity: "static-dir:/games/a",
    contentDigest: "build-digest-1",
    analyzer: "api",
    provider: "openai-compat",
    model: "vision-1",
    baseUrl: "http://127.0.0.1:11434/v1",
    language: "en",
    contextSize: 128000,
    inputPrice: 1,
    outputPrice: 2,
    cacheReadPrice: 0.5,
    timeoutMs: 90000,
    maxRetries: 2,
    externalTransferConsent: false,
    ...overrides,
  };
}

describe("analysis cache identity", () => {
  it("misses when build, project, analyzer/model/config, prompt/schema or consent changes", () => {
    const base = computeAnalysisCacheKey(baseInput());
    expect(computeAnalysisCacheKey(baseInput()).key).toBe(base.key);
    const variants: Array<AnalysisCacheIdentityInput> = [
      baseInput({ contentDigest: "build-digest-2" }),
      baseInput({ projectId: "proj-b" }),
      baseInput({ analyzer: "omp" }),
      baseInput({ model: "vision-2" }),
      baseInput({ provider: "omp" }),
      baseInput({ baseUrl: "http://127.0.0.1:9999/v1" }),
      baseInput({ language: "tr" }),
      baseInput({ inputPrice: 2 }),
      baseInput({ cacheReadPrice: 0.1 }),
      baseInput({ contextSize: 64000 }),
      baseInput({ timeoutMs: 30000 }),
      baseInput({ maxRetries: 0 }),
      baseInput({ externalTransferConsent: true }),
    ];
    for (const variant of variants) {
      expect(computeAnalysisCacheKey(variant).key).not.toBe(base.key);
    }
    expect(base.identity.promptRevision).toBe(ANALYSIS_PROMPT_REVISION);
    expect(base.identity.schemaRevision).toBe(ANALYSIS_SCHEMA_REVISION);
  });

  it("evaluates hit/stale/expired/corrupt states", () => {
    const { key, identity } = computeAnalysisCacheKey(baseInput());
    const entry: AnalysisCacheEntry = {
      version: 1,
      key,
      identity,
      savedAt: new Date(1000).toISOString(),
      expiresAt: new Date(1000 + URL_ANALYSIS_TTL_MS).toISOString(),
      result: {
        engine: "api",
        ok: true,
        language: "en",
        screenshotDataUrl: "data:image/jpeg;base64,AAAA",
        analysis: { genre: "test", summary: "s", controls: [], proposals: [] },
      },
    };
    expect(evaluateAnalysisCache(entry, key, 2000)).toBe("hit");
    expect(evaluateAnalysisCache(entry, key, 1000 + URL_ANALYSIS_TTL_MS + 1)).toBe("expired");
    expect(evaluateAnalysisCache(entry, "0".repeat(64), 2000)).toBe("stale");
    expect(evaluateAnalysisCache(null, key, 2000)).toBe("miss");
    expect(evaluateAnalysisCache(null, key, 2000, true)).toBe("corrupt");
  });

  it("persists per-project cache, isolates projects and never stores credentials", () => {
    const dir = tempDir("gqa-analysis-cache-");
    try {
      const { key, identity } = computeAnalysisCacheKey(baseInput());
      const entry: AnalysisCacheEntry = {
        version: 1,
        key,
        identity,
        savedAt: new Date().toISOString(),
        expiresAt: null,
        result: {
          engine: "api",
          ok: true,
          language: "en",
          screenshotDataUrl: "data:image/jpeg;base64,AAAA",
          analysis: { genre: "g", summary: "s", controls: [], proposals: [] },
        },
      };
      writeAnalysisCache(dir, "proj-a", entry);
      expect(readAnalysisCache(dir, "proj-a").entry?.key).toBe(key);
      expect(readAnalysisCache(dir, "proj-b").entry).toBeNull();
      const raw = fs.readFileSync(analysisCachePath(dir, "proj-a"), "utf-8");
      expect(raw).not.toContain("apiKey");
      expect(raw).not.toContain("secretRef");
      expect(raw).not.toContain("Bearer");

      // Corrupt cache is detected, not treated as a hit.
      fs.writeFileSync(analysisCachePath(dir, "proj-a"), "{not-json", "utf-8");
      expect(readAnalysisCache(dir, "proj-a")).toEqual({ entry: null, corrupt: true });
    } finally {
      removeDir(dir);
    }
  });
});
