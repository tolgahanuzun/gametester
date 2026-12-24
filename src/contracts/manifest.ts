import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ActionSpecSchema } from "./action.js";
import { PostconditionSchema } from "./observation.js";

export const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const IdSchema = z.string().regex(ID_PATTERN, "invalid id");

export const LOOPBACK_HOSTS: Record<string, true> = { "127.0.0.1": true, localhost: true, "[::1]": true, "::1": true };

export function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return LOOPBACK_HOSTS[u.hostname] === true || u.hostname === "::1";
  } catch {
    return false;
  }
}

export function urlOrigin(raw: string): string {
  return new URL(raw).origin;
}

export const ProfileSchema = z
  .object({
    id: IdSchema,
    viewport: z
      .object({
        width: z.number().int().min(200).max(4096),
        height: z.number().int().min(200).max(4096),
      })
      .strict(),
    deviceScaleFactor: z.number().min(1).max(4).default(1),
    isMobile: z.boolean().default(false),
    hasTouch: z.boolean().default(false),
    userAgent: z.string().min(1).optional(),
    /** Browser locale used for the context (default en-US). */
    locale: z.string().min(2).max(35).default("en-US"),
    /** Launch Chromium with --mute-audio (default true; opt out explicitly). */
    audioMuted: z.boolean().default(true),
  })
  .strict();
export type Profile = z.infer<typeof ProfileSchema>;

export const OBSERVATION_MODES = ["visual-only", "assisted-readonly", "fixture"] as const;
export const ObservationModeSchema = z.enum(OBSERVATION_MODES);
export type ObservationMode = z.infer<typeof ObservationModeSchema>;

export const PresetSchema = z
  .object({
    id: IdSchema,
    maxWallMs: z.number().int().min(100).max(24 * 3600 * 1000).default(60000),
    maxActions: z.number().int().min(1).max(100000).default(50),
    /** Hard cap on model decisions (one validated model response per decision). */
    maxModelCalls: z.number().int().min(0).max(10000).default(0),
    /**
     * Hard cap on real provider request attempts, including 429/5xx retries.
     * Defaults to maxModelCalls for backward compatibility when omitted.
     */
    maxModelAttempts: z.number().int().min(0).max(100000).optional(),
    /**
     * Optional hard USD cost cap. Requires known pricing and reported usage
     * for the selected provider; otherwise the run fails closed before any
     * external request instead of claiming a guaranteed monetary cap.
     */
    maxCostUsd: z.number().finite().nonnegative().max(1_000_000).optional(),
    maxArtifactBytes: z.number().int().min(1024).max(2_000_000_000).default(25_000_000),
    maxIdleMs: z.number().int().min(100).max(3600 * 1000).default(15000),
    perfSampling: z.boolean().default(false),
    perfSampleIntervalMs: z.number().int().min(200).max(60000).default(1000),
  })
  .strict();
export type Preset = z.infer<typeof PresetSchema>;

const StaticDirTargetSchema = z
  .object({
    id: IdSchema,
    type: z.literal("static-dir"),
    dir: z.string().min(1),
    entry: z.string().min(1).default("index.html"),
    query: z.string().optional(),
  })
  .strict();

const LocalUrlTargetSchema = z
  .object({
    id: IdSchema,
    type: z.literal("local-url"),
    url: z
      .string()
      .url()
      .refine((u) => isLoopbackUrl(u), "local-url must target loopback http(s) with explicit port"),
    query: z.string().optional(),
  })
  .strict();

const HttpsUrlTargetSchema = z
  .object({
    id: IdSchema,
    type: z.literal("https-url"),
    url: z.string().url(),
    allowedOrigins: z.array(z.string().url()).min(1),
    query: z.string().optional(),
  })
  .strict();

export const TargetSchema = z
  .discriminatedUnion("type", [StaticDirTargetSchema, LocalUrlTargetSchema, HttpsUrlTargetSchema])
  .superRefine((target, ctx) => {
    if (target.type === "https-url") {
      const u = new URL(target.url);
      if (u.protocol !== "https:") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "https-url must use https:" });
      }
      const origins = target.allowedOrigins.map((o) => {
        try {
          return new URL(o).origin;
        } catch {
          return "";
        }
      });
      if (!origins.includes(u.origin)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "allowedOrigins must include the target origin",
        });
      }
    }
    if (target.type === "local-url") {
      const u = new URL(target.url);
      if (!u.port) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "local-url must include an explicit port",
        });
      }
    }
  });
export type Target = z.infer<typeof TargetSchema>;

export const RouteStepTimingSchema = z
  .object({
    /** Intent time offset (ms) from the segment's first observation. */
    startMs: z.number().int().nonnegative(),
    /** Result/observation time offset (ms) from the segment's first observation. */
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine((value) => value.endMs >= value.startMs, "endMs must be >= startMs");

export const RouteStepSchema = z
  .object({
    description: z.string().optional(),
    action: ActionSpecSchema,
    postcondition: PostconditionSchema.optional(),
    screenshot: z.boolean().optional(),
    /** Recorded outcome: whether this action produced a visual state change. Used by replay divergence guards. */
    expectedVisualChange: z.boolean().optional(),
    /** Recorded wall-clock timing for virtual-clock replay (preserves level timers without real-hour waits). */
    timing: RouteStepTimingSchema.optional(),
  })
  .strict();
export type RouteStep = z.infer<typeof RouteStepSchema>;

export const RouteStartStateSchema = z
  .object({
    profileId: z.string().optional(),
    viewportCss: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict().optional(),
    visualHash: z.string().nullable().optional(),
  })
  .strict();
export type RouteStartState = z.infer<typeof RouteStartStateSchema>;

export const RouteSessionClockSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  timeMs: z.number().int().nonnegative(),
}).strict();
export type RouteSessionClock = z.infer<typeof RouteSessionClockSchema>;

export const RouteSchema = z
  .object({
    version: z.literal(1),
    /** Initial state captured when the route lineage started (used by replay divergence guards). */
    startState: RouteStartStateSchema.optional(),
    /**
     * Step indexes where a resumed run began on a fresh page with persisted
     * browser storage. Replay reloads before these steps without counting an
     * extra action.
     */
    sessionBoundaries: z.array(z.number().int().nonnegative()).max(100).optional(),
    /** Recorded wall-clock anchor for each page session, including step zero. */
    sessionClocks: z.array(RouteSessionClockSchema).max(101).optional(),
    steps: z.array(RouteStepSchema).min(1),
  })
  .strict()
  .superRefine((route, ctx) => {
    if (!route.sessionClocks) return;
    const expected = [0, ...(route.sessionBoundaries ?? [])];
    if (route.sessionClocks.length !== expected.length ||
      route.sessionClocks.some((clock, i) => clock.stepIndex !== expected[i] ||
        clock.stepIndex >= route.steps.length || (i > 0 && clock.stepIndex <= route.sessionClocks![i - 1]!.stepIndex))) {
      ctx.addIssue({ code: "custom", message: "Session clocks must match the ordered session boundaries" });
    }
  });
export type Route = z.infer<typeof RouteSchema>;

export const ScenarioSchema = z
  .object({
    id: IdSchema,
    targetId: IdSchema,
    mode: z.enum(["smoke", "replay", "explore"]),
    profile: z.string().default("desktop"),
    preset: z.string().default("default"),
    goal: z.string().min(1).optional(),
    allowReload: z.boolean().default(false),
    route: z.string().min(1).optional(),
    steps: z.array(RouteStepSchema).min(1).optional(),
    seed: z.number().int().optional(),
    /**
     * What the model may observe: visual-only (default) never exposes
     * __GAME_QA_PROBE__; assisted-readonly exposes a sanitized read-only probe;
     * fixture exposes fixture hints/self-reports for deterministic CI runs.
     */
    observationMode: ObservationModeSchema.default("visual-only"),
    /** Independent terminal goal verifier evaluated after the policy reports done. */
    terminalPostcondition: PostconditionSchema.optional(),
  })
  .strict();
export type Scenario = z.infer<typeof ScenarioSchema>;

export const ModelConfigSchema = z
  .object({
    provider: z.enum(["fake", "openai-compat", "omp"]).default("fake"),
    baseUrl: z.string().url().optional(),
    model: z.string().min(1).optional(),
    apiKeyEnv: z.string().min(1).optional(),
    allowExternalModel: z.boolean().default(false),
    timeoutMs: z.number().int().min(100).max(120000).default(90000),
    maxRetries: z.number().int().min(0).max(5).default(2),
    maxRetryDelayMs: z.number().int().min(10).max(60000).default(5000),
  })
  .strict();
export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const ManifestSchema = z
  .object({
    version: z.literal(1),
    projectId: IdSchema,
    name: z.string().min(1),
    targets: z.array(TargetSchema).min(1),
    profiles: z.array(ProfileSchema).default([]),
    presets: z.array(PresetSchema).default([]),
    scenarios: z.array(ScenarioSchema).min(1),
    model: ModelConfigSchema.optional(),
  })
  .strict();
export type Manifest = z.infer<typeof ManifestSchema>;

export const BUILTIN_PROFILES: readonly Profile[] = [
  {
    id: "desktop",
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    locale: "en-US",
    audioMuted: true,
  },
  {
    id: "mobile-portrait",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    locale: "en-US",
    audioMuted: true,
  },
  {
    id: "mobile-narrow",
    viewport: { width: 360, height: 640 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: "en-US",
    audioMuted: true,
  },
];

export const BUILTIN_PRESETS: readonly Preset[] = [
  {
    id: "default",
    maxWallMs: 60000,
    maxActions: 50,
    maxModelCalls: 0,
    maxArtifactBytes: 25_000_000,
    maxIdleMs: 15000,
    perfSampling: false,
    perfSampleIntervalMs: 1000,
  },
];

export interface ManifestValidationIssue {
  path: string;
  message: string;
}

export interface ParsedManifest {
  manifest: Manifest;
  profiles: Map<string, Profile>;
  presets: Map<string, Preset>;
  targets: Map<string, Target>;
  scenarios: Map<string, Scenario>;
}

export class ManifestValidationError extends Error {
  constructor(public readonly issues: ManifestValidationIssue[]) {
    super(`Invalid manifest: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
    this.name = "ManifestValidationError";
  }
}

/**
 * Validate manifest structure and cross-references. Structural/semantic only;
 * file existence is checked separately by validateManifestFiles().
 */
export function validateManifestObject(raw: unknown): ParsedManifest {
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ManifestValidationError(
      parsed.error.issues.map((i) => ({ path: i.path.join(".") || "<root>", message: i.message })),
    );
  }
  const manifest = parsed.data;
  const issues: ManifestValidationIssue[] = [];

  const profiles = new Map<string, Profile>();
  for (const p of [...BUILTIN_PROFILES, ...manifest.profiles]) {
    if (profiles.has(p.id)) {
      issues.push({ path: `profiles.${p.id}`, message: "duplicate profile id" });
    }
    profiles.set(p.id, p);
  }

  const presets = new Map<string, Preset>();
  for (const p of [...BUILTIN_PRESETS, ...manifest.presets]) {
    if (presets.has(p.id) && !BUILTIN_PRESETS.some((b) => b.id === p.id)) {
      issues.push({ path: `presets.${p.id}`, message: "duplicate preset id" });
    }
    presets.set(p.id, p);
  }

  const targets = new Map<string, Target>();
  for (const t of manifest.targets) {
    if (targets.has(t.id)) issues.push({ path: `targets.${t.id}`, message: "duplicate target id" });
    targets.set(t.id, t);
  }

  const scenarios = new Map<string, Scenario>();
  for (const s of manifest.scenarios) {
    if (scenarios.has(s.id)) {
      issues.push({ path: `scenarios.${s.id}`, message: "duplicate scenario id" });
    }
    scenarios.set(s.id, s);
    if (!targets.has(s.targetId)) {
      issues.push({ path: `scenarios.${s.id}.targetId`, message: `unknown target ${s.targetId}` });
    }
    if (!profiles.has(s.profile)) {
      issues.push({ path: `scenarios.${s.id}.profile`, message: `unknown profile ${s.profile}` });
    }
    const preset = presets.get(s.preset);
    if (!preset) {
      issues.push({ path: `scenarios.${s.id}.preset`, message: `unknown preset ${s.preset}` });
    }
    if (s.mode === "replay" && !s.route && !s.steps) {
      issues.push({
        path: `scenarios.${s.id}`,
        message: "replay scenario requires route file or inline steps",
      });
    }
    if (s.mode === "explore" && preset && preset.maxModelCalls < 1) {
      issues.push({
        path: `scenarios.${s.id}.preset`,
        message: "explore scenario requires preset.maxModelCalls >= 1",
      });
    }
    if (s.mode === "explore" && !s.goal) {
      issues.push({ path: `scenarios.${s.id}.goal`, message: "explore scenario requires a goal" });
    }
  }

  if (issues.length > 0) throw new ManifestValidationError(issues);
  return { manifest, profiles, presets, targets, scenarios };
}

export function validateManifestFiles(manifest: Manifest, baseDir: string): ManifestValidationIssue[] {
  const issues: ManifestValidationIssue[] = [];
  const resolve = (p: string) => (p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) ? p : `${baseDir.replace(/[\\/]+$/, "")}/${p}`);
  for (const t of manifest.targets) {
    if (t.type === "static-dir") {
      const dir = resolve(t.dir);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        issues.push({ path: `targets.${t.id}.dir`, message: `static-dir not found: ${dir}` });
        continue;
      }
      const entry = path.resolve(dir, t.entry.replace(/^\/+/, ""));
      const rel = path.relative(path.resolve(dir), entry);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        issues.push({ path: `targets.${t.id}.entry`, message: "entry escapes static-dir" });
      } else if (!fs.existsSync(entry) || !fs.statSync(entry).isFile()) {
        issues.push({ path: `targets.${t.id}.entry`, message: `entry not found: ${t.entry}` });
      }
    }
  }
  for (const s of manifest.scenarios) {
    if (s.route) {
      const routePath = resolve(s.route);
      if (!fs.existsSync(routePath) || !fs.statSync(routePath).isFile()) {
        issues.push({ path: `scenarios.${s.id}.route`, message: `route file not found: ${routePath}` });
      } else {
        try {
          const raw = JSON.parse(fs.readFileSync(routePath, "utf-8")) as unknown;
          const parsed = RouteSchema.safeParse(raw);
          if (!parsed.success) {
            issues.push({ path: `scenarios.${s.id}.route`, message: "route file failed schema validation" });
          }
        } catch {
          issues.push({ path: `scenarios.${s.id}.route`, message: "route file is not valid JSON" });
        }
      }
    }
  }
  return issues;
}

export function formatManifestForRegistry(manifest: Manifest, baseDir: string): Manifest {
  const abs = (p: string) =>
    p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) ? path.normalize(p) : path.resolve(baseDir, p);
  return {
    ...manifest,
    targets: manifest.targets.map((t) => (t.type === "static-dir" ? { ...t, dir: abs(t.dir) } : t)),
    scenarios: manifest.scenarios.map((s) => (s.route ? { ...s, route: abs(s.route) } : s)),
  };
}
