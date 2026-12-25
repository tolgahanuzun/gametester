import { z } from "zod";
import { ActionOutcomeSchema } from "../../contracts/action-outcome.js";
import { GoalVerificationSchema } from "../../contracts/run.js";
import { SemanticActionSchema, type SemanticAction } from "../map/schema.js";

const key = z.string().min(1);
const counter = z.number().int().nonnegative();
const cell = z.tuple([counter, counter]);
const observationMode = z.enum(["visual-only", "source-assisted"]);

export const LearningScopeSchema = z.object({
  projectId: key,
  buildDigest: key,
  /** Immutable version or content digest of the rules actually used. */
  mapVersion: key,
}).strict();
export type LearningScope = z.infer<typeof LearningScopeSchema>;

export const ExperienceIntentSchema = SemanticActionSchema;
export type ExperienceIntent = SemanticAction;

export const ExperienceBoardSchema = z.object({
  observationId: key,
  levelId: key,
  pieces: z.array(z.object({
    id: key,
    color: key,
    shape: key.optional(),
    cells: z.array(cell).min(1),
    lock: z.object({ status: z.enum(["none", "locked", "unknown"]) }).strict(),
  }).strict()),
  /** Rule-engine deductions evaluated on this board, not proof an exit worked. */
  legalExits: z.array(z.object({ pieceId: key, gateId: key, gateColor: key }).strict()),
}).strict().superRefine((board, ctx) => {
  const ids = new Set<string>();
  const occupied = new Set<string>();
  for (const piece of board.pieces) {
    if (ids.has(piece.id)) ctx.addIssue({ code: "custom", message: "Duplicate piece ID" });
    ids.add(piece.id);
    for (const point of piece.cells) {
      const id = point.join(",");
      if (occupied.has(id)) ctx.addIssue({ code: "custom", message: "Overlapping piece cells" });
      occupied.add(id);
    }
  }
  const exits = new Set<string>();
  for (const exit of board.legalExits) {
    if (!ids.has(exit.pieceId)) ctx.addIssue({ code: "custom", message: "Exit references an absent piece" });
    const id = JSON.stringify([exit.pieceId, exit.gateId]);
    if (exits.has(id)) ctx.addIssue({ code: "custom", message: "Duplicate legal exit" });
    exits.add(id);
  }
});
export type ExperienceBoard = z.infer<typeof ExperienceBoardSchema>;

export const ActionExperienceSchema = z.object({
  runId: key,
  branchId: key,
  actionId: key,
  seq: counter,
  attempt: z.number().int().positive(),
  mode: observationMode,
  /** Observed means the two captured states are independently grounded, not the world-model prediction. */
  provenance: z.enum(["observed", "hypothesis", "seeded"]),
  action: ExperienceIntentSchema,
  before: ExperienceBoardSchema,
  after: ExperienceBoardSchema.nullable(),
  dispatched: z.boolean(),
  guard: ActionOutcomeSchema.shape.guard,
  outcome: ActionOutcomeSchema.shape.kind,
  inputRevision: counter.optional(),
  artifactRefs: z.array(key).optional(),
  /** Only when a browser observation directly distinguishes rejection from no-action/no-change. */
  observedRejection: z.enum(["gate_rejected", "target_not_locked"]).optional(),
}).strict();
export type ActionExperience = z.infer<typeof ActionExperienceSchema>;

export const LearningTerminalSchema = z.object({
  runId: key,
  branchId: key,
  state: z.enum(["completed", "blocked", "failed", "cancelled", "interrupted"]),
  goalVerification: GoalVerificationSchema.nullable(),
  inputRevision: counter,
  sourceMode: observationMode,
}).strict();
export type LearningTerminal = z.infer<typeof LearningTerminalSchema>;
export type LearningMode = LearningTerminal["sourceMode"];

const evidenceRef = z.object({
  runId: key,
  branchId: key,
  actionId: key,
  levelId: key,
  attempt: z.number().int().positive(),
  beforeObservationId: key,
  afterObservationId: key,
  artifactRefs: z.array(key),
  claims: z.enum(["candidate", "supports", "contradicts"]),
}).strict();

export const KnowledgeLessonSchema = z.object({
  id: key,
  mode: observationMode,
  strategy: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("clear_blocker"), blockerColor: key, targetColor: key, gateColor: key }).strict(),
    z.object({ kind: z.literal("unlock_requires_lock") }).strict(),
  ]),
  status: z.enum(["candidate", "observed_verified", "contradicted"]),
  evidence: z.array(evidenceRef).min(1),
}).strict();
export type KnowledgeLesson = z.infer<typeof KnowledgeLessonSchema>;
export type LessonEvidence = z.infer<typeof evidenceRef>;

export const KnowledgeSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  scope: LearningScopeSchema,
  revision: counter,
  priorRevision: counter.nullable(),
  createdAt: z.string().nullable(),
  lessons: z.array(KnowledgeLessonSchema),
}).strict();
export type KnowledgeSnapshot = z.infer<typeof KnowledgeSnapshotSchema>;

export const LearningReportSchema = z.object({
  schemaVersion: z.literal(1),
  scope: LearningScopeSchema,
  terminal: LearningTerminalSchema,
  status: z.enum(["pending", "completed"]),
  evidenceRecords: counter,
  observedRecords: counter,
  candidateLessons: counter,
  verifiedLessons: counter,
  contradictedLessons: counter,
  publishedRevision: counter.nullable(),
}).strict();
export type LearningReport = z.infer<typeof LearningReportSchema>;
