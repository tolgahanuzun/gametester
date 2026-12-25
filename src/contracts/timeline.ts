import { z } from "zod";
import { ActionOutcomeSchema } from "./action-outcome.js";

const Base = {
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  tMs: z.number().nonnegative(),
  utc: z.string(),
};

const RunStartedEvent = z.object({
  ...Base,
  type: z.literal("run.started"),
  mode: z.enum(["smoke", "replay", "explore"]),
  profileId: z.string(),
  targetId: z.string(),
  scenarioId: z.string(),
  presetId: z.string(),
  clockMode: z.enum(["real-time", "learning-paused"]).optional(),
});

const RunCheckpointEvent = z.object({
  ...Base,
  type: z.literal("run.checkpoint"),
  elapsedWallMs: z.number().int().nonnegative(),
  actionsCount: z.number().int().nonnegative(),
  modelCallsCount: z.number().int().nonnegative(),
  artifactBytes: z.number().int().nonnegative(),
  decisionCount: z.number().int().nonnegative().optional(),
  attemptCount: z.number().int().nonnegative().optional(),
});

const RunStoppedEvent = z.object({
  ...Base,
  type: z.literal("run.stopped"),
  state: z.string(),
  verdict: z.string().nullable(),
  stopReason: z.string().nullable(),
  goalVerification: z.string().nullable().optional(),
  transitionDetail: z.string().optional(),
  detail: z.string().optional(),
});

const ObservationCapturedEvent = z.object({
  ...Base,
  type: z.literal("observation.captured"),
  observationId: z.string(),
  artifactId: z.string().nullable(),
  viewportCss: z.object({ width: z.number(), height: z.number() }),
  imagePixels: z.object({ width: z.number(), height: z.number() }),
  visualHash: z.string().nullable().optional(),
  duplicateOfPrevious: z.boolean().optional(),
  /** Optional timing instrumentation for benchmark/reporting. */
  captureMs: z.number().nonnegative().optional(),
  encodeMs: z.number().nonnegative().optional(),
  frameBytes: z.number().int().nonnegative().optional(),
});

const ModelDecisionEvent = z.object({
  ...Base,
  type: z.literal("model.decision"),
  durationMs: z.number().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative().optional(),
  completionTokens: z.number().int().nonnegative().optional(),
  inputBytes: z.number().int().nonnegative().optional(),
  costKind: z.string().optional(),
  role: z.enum(["primary", "helper"]).optional(),
  outcome: z.string().optional(),
  escalationReason: z.string().optional(),
  helperError: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  gameClockPausedMs: z.number().nonnegative().optional(),
});

const ActionIntentEvent = z.object({
  ...Base,
  type: z.literal("action.intent"),
  actionId: z.string(),
  input: z.unknown(),
  policySource: z.string(),
  description: z.string().optional(),
  gameClockPausedMs: z.number().nonnegative().optional(),
});

const ActionResultEvent = z.object({
  ...Base,
  type: z.literal("action.result"),
  actionId: z.string(),
  dispatched: z.boolean(),
  observationBefore: z.string(),
  observationAfter: z.string().nullable(),
  postcondition: z
    .object({ ok: z.boolean(), detail: z.string() })
    .nullable()
    .optional(),
  error: z.string().nullable().optional(),
  outcome: ActionOutcomeSchema.optional(),
  mapGuard: z.enum(["passed","failed","unverified"]).optional(),
  guardObservationId: z.string().optional(),
  gameClockPausedMs: z.number().nonnegative().optional(),
});

const ConsoleEvent = z.object({
  ...Base,
  type: z.literal("console.event"),
  level: z.string(),
  text: z.string(),
});

const PageErrorEvent = z.object({
  ...Base,
  type: z.literal("page.error"),
  message: z.string(),
  stack: z.string().nullable().optional(),
});

const PageCrashEvent = z.object({
  ...Base,
  type: z.literal("page.crash"),
  message: z.string(),
});

const WebglContextLostEvent = z.object({
  ...Base,
  type: z.literal("webgl.context_lost"),
  count: z.number().int().positive(),
});

const NetworkNon2xxEvent = z.object({
  ...Base,
  type: z.literal("network.non2xx"),
  url: z.string(),
  status: z.number(),
  method: z.string(),
});

const NetworkFailedEvent = z.object({
  ...Base,
  type: z.literal("network.failed"),
  url: z.string(),
  failure: z.string(),
});

const NetworkBlockedEvent = z.object({
  ...Base,
  type: z.literal("network.blocked_by_policy"),
  url: z.string(),
  reason: z.string(),
});

const PerfSampleEvent = z.object({
  ...Base,
  type: z.literal("perf.sample"),
  rafP50Ms: z.number().nullable(),
  rafP95Ms: z.number().nullable(),
  rafP99Ms: z.number().nullable(),
  longTasks: z.number().int().nonnegative(),
  webglContextLost: z.number().int().nonnegative(),
  jsHeapBytes: z.number().nullable(),
});

export const TimelineEventSchema = z.discriminatedUnion("type", [
  RunStartedEvent,
  RunCheckpointEvent,
  RunStoppedEvent,
  ObservationCapturedEvent,
  ActionIntentEvent,
  ActionResultEvent,
  ConsoleEvent,
  PageErrorEvent,
  PageCrashEvent,
  WebglContextLostEvent,
  NetworkNon2xxEvent,
  NetworkFailedEvent,
  NetworkBlockedEvent,
  PerfSampleEvent,
  ModelDecisionEvent,
]);
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type TimelineEventInput = DistributiveOmit<
  TimelineEvent,
  "schemaVersion" | "runId" | "seq" | "tMs" | "utc"
>;
