import { z } from "zod";
import { IntelligenceOptionsSchema } from "../intelligence/runtime.js";
import { GameMapSchema } from "../intelligence/map/index.js";

import {
  AppError,
  ConflictError,
  InvalidInputError,
  type ToolErrorCode,
} from "../contracts/errors.js";
import { ManifestValidationError } from "../contracts/manifest.js";
import { StaleObservationError } from "../contracts/action.js";
import { InvalidTransitionError } from "../runner/state-machine.js";
import { PathSecurityError } from "../security/paths.js";
import type { PlaytestService } from "../runner/service.js";

export type McpErrorCode = ToolErrorCode | "internal_error";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MapSelectionInput=z.object({projectId:z.string().min(1),scenarioId:z.string().min(1),buildVersion:z.number().int().positive().optional()}).strict();
const MapImportInput=MapSelectionInput.extend({map:z.record(z.string(),z.unknown())});
const MapQueryInput=z.object({runId:z.string().min(1),observationId:z.string().regex(/^obs_\d+$/)}).strict();
const mapTools: ToolDefinition[] = [
  {name:"get_game_map_schema",description:"Read the Game Map JSON v1 schema to prepare a private mapping for a registered game.",inputSchema:{type:"object",properties:{},additionalProperties:false}},
  {name:"import_game_map",description:"Validate and activate a private Game Map JSON for an exact project target and build.",inputSchema:z.toJSONSchema(MapImportInput)},
  {name:"get_game_map",description:"Read active map version and lesson-count metadata without returning source or save data.",inputSchema:z.toJSONSchema(MapSelectionInput)},
  {name:"query_run_map",description:"Read map-backed candidate actions for the exact current run observation. Does not perform actions.",inputSchema:z.toJSONSchema(MapQueryInput)},
  {name:"get_learning_report",description:"Read completed-session learning counts; optionally include private state evidence and unverified candidates.",inputSchema:{type:"object",properties:{runId:{type:"string"},includeEvidence:{type:"boolean"}},required:["runId"],additionalProperties:false}},
  {name:"get_learning_batch",description:"Read independent learning branch results and identify the earliest externally verified winner.",inputSchema:{type:"object",properties:{batchId:{type:"string"}},required:["batchId"],additionalProperties:false}},
  {name:"cancel_learning_batch",description:"Cancel only active/queued members of the specified Learning Engine batch.",inputSchema:{type:"object",properties:{batchId:{type:"string"}},required:["batchId"],additionalProperties:false}},
];
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_projects",
    description: "List registered playtest projects (validated manifest registry).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "describe_project",
    description: "Describe a registered project: targets, scenarios, profiles, presets.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "start_run",
    description:
      "Queue a playtest run for a registered project/scenario. Requires a live worker; idempotencyKey deduplicates identical payloads and conflicts on different payloads.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        scenarioId: { type: "string" },
        profileId: { type: "string" },
        presetId: { type: "string" },
        idempotencyKey: { type: "string" },
        intelligence: z.toJSONSchema(IntelligenceOptionsSchema,{io:"input"}),
      },
      required: ["projectId", "scenarioId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_run",
    description: "Get run state, verdict, stopReason, counters and finding count.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_findings",
    description: "List validated findings for a run with cursor pagination (max 50).",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_artifact",
    description:
      "Get metadata and a small safe preview/URI for a registered artifact. Raw paths are never accepted.",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        artifactId: { type: "string" },
      },
      required: ["runId", "artifactId"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_run",
    description: "Request cancellation of a run (idempotent). Releases held inputs via the worker.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "export_report",
    description: "Export the terminal run as a shareable ZIP (report.md, findings, timeline, evidence).",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_batch_summary",
    description: "Get aggregate summary across all runs in a batch (counts and overall verdict).",
    inputSchema: {
      type: "object",
      properties: { batchId: { type: "string" } },
      required: ["batchId"],
      additionalProperties: false,
    },
  },
  {
    name: "rerun_failed_in_batch",
    description: "Re-queue only non-passed terminal runs from a batch into a new linked batch.",
    inputSchema: {
      type: "object",
      properties: { batchId: { type: "string" } },
      required: ["batchId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_test_plans",
    description: "List versioned reusable test plans saved for a project.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "run_test_plan",
    description: "Queue a batch execution for a saved test plan.",
    inputSchema: {
      type: "object",
      properties: {
        planId: { type: "string" },
        idempotencyKey: { type: "string" },
      },
      required: ["planId"],
      additionalProperties: false,
    },
  },
  {
    name: "export_run_route",
    description: "Export successful matched actions from a run as a strict RouteSchema JSON.",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
      required: ["runId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_coverage_records",
    description: "List persisted build-aware coverage records for a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        buildDigest: { type: "string" },
      },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  ...mapTools,
];

const ListProjectsInput = z.object({}).strict();
const DescribeProjectInput = z.object({ projectId: z.string().min(1) }).strict();
const StartRunInput = z
  .object({
    projectId: z.string().min(1),
    scenarioId: z.string().min(1),
    profileId: z.string().min(1).optional(),
    presetId: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).max(128).optional(),
    intelligence:IntelligenceOptionsSchema.optional(),
  })
  .strict();
const GetRunInput = z.object({ runId: z.string().min(1) }).strict();
const ListFindingsInput = z
  .object({
    runId: z.string().min(1),
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();
const GetArtifactInput = z.object({ runId: z.string().min(1), artifactId: z.string().min(1) }).strict();
const CancelRunInput = z.object({ runId: z.string().min(1) }).strict();
const ExportReportInput = z.object({ runId: z.string().min(1) }).strict();
const BatchIdInput = z.object({ batchId: z.string().min(1) }).strict();
const ListTestPlansInput = z.object({ projectId: z.string().min(1) }).strict();
const RunTestPlanInput = z
  .object({ planId: z.string().min(1), idempotencyKey: z.string().min(1).max(128).optional() })
  .strict();
const ListCoverageInput = z
  .object({ projectId: z.string().min(1), buildDigest: z.string().min(1).optional() })
  .strict();

export function mapErrorToCode(err: unknown): { code: McpErrorCode; message: string } {
  if (err instanceof AppError) return { code: err.code, message: err.message };
  if (err instanceof ManifestValidationError) return { code: "invalid_input", message: err.message };
  if (err instanceof PathSecurityError) return { code: "forbidden", message: err.message };
  if (err instanceof z.ZodError) {
    return {
      code: "invalid_input",
      message: err.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; "),
    };
  }
  if (err instanceof InvalidTransitionError || err instanceof ConflictError) {
    return { code: "conflict", message: err.message };
  }
  if (err instanceof StaleObservationError) return { code: "conflict", message: err.message };
  return { code: "internal_error", message: err instanceof Error ? err.message : String(err) };
}

export interface ToolCallResponse {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
}

function ok(result: Record<string, unknown>): ToolCallResponse {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
  };
}

function fail(code: McpErrorCode, message: string): ToolCallResponse {
  const payload = { code, message };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export async function callTool(
  service: PlaytestService,
  name: string,
  rawArgs: unknown,
): Promise<ToolCallResponse> {
  try {
    const args = rawArgs ?? {};
    switch (name) {
      case "list_projects": {
        ListProjectsInput.parse(args);
        return ok({ projects: service.listProjects() });
      }
      case "describe_project": {
        const input = DescribeProjectInput.parse(args);
        return ok(service.describeProject(input.projectId));
      }
      case "start_run": {
        const input = StartRunInput.parse(args);
        const result = service.startRunBatch(
          {
            projectId: input.projectId,
            scenarioId: input.scenarioId,
            profileId: input.profileId,
            presetId: input.presetId,
            idempotencyKey: input.idempotencyKey ?? null,
            intelligence:input.intelligence,
          },
          { requireLiveWorker: true, guidedStart: true },
        );
        return ok({
          runId: result.runs[0]!.runId,
          batchId: result.batchId,
          state: result.runs[0]!.state,
          ...(result.runs.length>1?{runIds:result.runs.map((run)=>run.runId)}:{}),
          created: result.created,
        });
      }
      case "get_run": {
        const input = GetRunInput.parse(args);
        const run = service.getRun(input.runId);
        return ok({
          run,
          findingsCount: service.store.countFindings(run.runId),
          progress: {
            elapsedWallMs: run.elapsedWallMs,
            actionsCount: run.actionsCount,
            modelCallsCount: run.modelCallsCount,
            artifactBytes: run.artifactBytes,
          },
        });
      }
      case "list_findings": {
        const input = ListFindingsInput.parse(args);
        const result = service.listFindings(input.runId, {
          cursor: input.cursor ?? null,
          limit: input.limit ?? 20,
        });
        return ok({ findings: result.findings, nextCursor: result.nextCursor });
      }
      case "get_artifact": {
        const input = GetArtifactInput.parse(args);
        return ok({ ...service.getArtifact(input.runId, input.artifactId) });
      }
      case "cancel_run": {
        const input = CancelRunInput.parse(args);
        const result = service.cancelRun(input.runId);
        const cancelled = result.run.state === "cancelled" || !result.alreadyTerminal;
        return ok({
          runId: result.run.runId,
          state: result.run.state,
          cancelled,
          alreadyTerminal: result.alreadyTerminal,
          run: result.run,
        });
      }
      case "export_report": {
        const input = ExportReportInput.parse(args);
        const exported = await service.exportReport(input.runId);
        return ok({
          runId: exported.runId,
          reportMarkdown: exported.reportMarkdown,
          zipPath: exported.zipPath,
          zipBytes: exported.zipBytes,
          zipSha256: exported.zipSha256,
          artifactId: exported.artifact.artifactId,
        });
      }
      case "get_batch_summary": {
        const input = BatchIdInput.parse(args);
        return ok(service.getBatchSummary(input.batchId));
      }
      case "rerun_failed_in_batch": {
        const input = BatchIdInput.parse(args);
        return ok(service.rerunFailedInBatch(input.batchId));
      }
      case "list_test_plans": {
        const input = ListTestPlansInput.parse(args);
        return ok({ plans: service.listTestPlans(input.projectId) });
      }
      case "run_test_plan": {
        const input = RunTestPlanInput.parse(args);
        const result = service.runTestPlan(input.planId, {
          idempotencyKey: input.idempotencyKey ?? undefined,
          guidedStart: true,
        });
        return ok({
          batchId: result.batchId,
          runs: result.runs,
          planVersion: result.planVersion,
          workflow: result.workflow,
        });
      }
      case "export_run_route": {
        const input = ExportReportInput.parse(args);
        return ok(service.exportRunAsRoute(input.runId));
      }
      case "list_coverage_records": {
        const input = ListCoverageInput.parse(args);
        return ok({ records: service.store.listCoverageRecords(input.projectId, input.buildDigest) });
      }
      case "get_game_map_schema":
        ListProjectsInput.parse(args);
        return ok({schema:z.toJSONSchema(GameMapSchema,{io:"input"})});
      case "import_game_map": {
        const {projectId,scenarioId,buildVersion,map}=MapImportInput.parse(args);
        return ok(service.importGameMap(projectId,scenarioId,map,buildVersion));
      }
      case "get_game_map": {
        const {projectId,scenarioId,buildVersion}=MapSelectionInput.parse(args);
        return ok({map:service.getGameMap(projectId,scenarioId,buildVersion)});
      }
      case "query_run_map": {
        const {runId,observationId}=MapQueryInput.parse(args);
        return ok({advisory:service.queryRunMap(runId,observationId)});
      }
      case "get_learning_report": {
        const input=GetRunInput.extend({includeEvidence:z.boolean().optional()}).parse(args);
        return ok({learning:service.getLearningReport(input.runId,input.includeEvidence)});
      }
      case "get_learning_batch":
        return ok(service.getIntelligenceBatch(BatchIdInput.parse(args).batchId));
      case "cancel_learning_batch":
        return ok({runs:service.cancelIntelligenceBatch(BatchIdInput.parse(args).batchId)});
      default: {
        throw new InvalidInputError(`Unknown tool: ${name}`);
      }
    }
  } catch (err) {
    const mapped = mapErrorToCode(err);
    return fail(mapped.code, mapped.message);
  }
}
