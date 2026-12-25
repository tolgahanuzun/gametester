import { afterEach, describe, expect, it } from "vitest";
import { AppError, ConflictError, ForbiddenError, UnknownTargetError, WorkerUnavailableError } from "../../src/contracts/errors.js";
import { TOOL_DEFINITIONS, callTool, mapErrorToCode } from "../../src/mcp/tools.js";
import { parsePlaytestUri } from "../../src/mcp/resources.js";
import { PlaytestService } from "../../src/runner/service.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

describe("MCP tool contract", () => {
  it("exposes the typed MCP tools", () => {
    expect(TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "list_projects",
      "describe_project",
      "start_run",
      "get_run",
      "list_findings",
      "get_artifact",
      "cancel_run",
      "export_report",
      "get_batch_summary",
      "rerun_failed_in_batch",
      "list_test_plans",
      "run_test_plan",
      "export_run_route",
      "list_coverage_records",
      "get_game_map_schema",
      "import_game_map",
      "get_game_map",
      "query_run_map",
      "get_learning_report",
      "get_learning_batch",
      "cancel_learning_batch",
    ]);
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema["type"]).toBe("object");
    }
  });

  it("maps domain errors to standard error codes", () => {
    expect(mapErrorToCode(new AppError("invalid_input", "x")).code).toBe("invalid_input");
    expect(mapErrorToCode(new UnknownTargetError("x")).code).toBe("unknown_target");
    expect(mapErrorToCode(new ForbiddenError("x")).code).toBe("forbidden");
    expect(mapErrorToCode(new ConflictError("x")).code).toBe("conflict");
    expect(mapErrorToCode(new WorkerUnavailableError()).code).toBe("worker_unavailable");
    expect(mapErrorToCode(new AppError("budget_exhausted", "x")).code).toBe("budget_exhausted");
    expect(mapErrorToCode(new Error("boom")).code).toBe("internal_error");
  });

  it("validates tool inputs and returns structured errors", async () => {
    const dir = tempDir("gqa-mcp-");
    dirs.push(dir);
    const service = new PlaytestService({ dataDir: dir });
    try {
      const bad = await callTool(service, "get_run", {});
      expect(bad.isError).toBe(true);
      expect(bad.structuredContent?.["code"]).toBe("invalid_input");

      const unknownTool = await callTool(service, "delete_everything", {});
      expect(unknownTool.structuredContent?.["code"]).toBe("invalid_input");

      const projects = await callTool(service, "list_projects", {});
      expect(projects.isError).toBeUndefined();
      expect(projects.structuredContent?.["projects"]).toEqual([]);

      const describe = await callTool(service, "describe_project", { projectId: "nope" });
      expect(describe.structuredContent?.["code"]).toBe("unknown_target");

      const start = await callTool(service, "start_run", { projectId: "fixtures", scenarioId: "dom-menu-smoke" });
      expect(start.structuredContent?.["code"]).toBe("worker_unavailable");

      const unknownRun = await callTool(service, "get_run", { runId: "run_missing000" });
      expect(unknownRun.structuredContent?.["code"]).toBe("invalid_input");
    } finally {
      service.close();
    }
  });
});

describe("MCP resource URI contract", () => {
  it("parses valid report/findings/artifact URIs", () => {
    expect(parsePlaytestUri("playtest://runs/run_abcd1234/report")).toEqual({
      runId: "run_abcd1234",
      kind: "report",
    });
    expect(parsePlaytestUri("playtest://runs/run_abcd1234/findings")).toEqual({
      runId: "run_abcd1234",
      kind: "findings",
    });
    expect(parsePlaytestUri("playtest://runs/run_abcd1234/artifacts/art_abcd1234")).toEqual({
      runId: "run_abcd1234",
      kind: "artifact",
      artifactId: "art_abcd1234",
    });
  });

  it("forbids traversal, encoded separators, unknown hosts and invalid ids", () => {
    for (const bad of [
      "playtest://runs/../etc/passwd",
      "playtest://runs/run_abcd1234/artifacts/..%2F..%2Fsecret",
      "playtest://runs/run_abcd1234/artifacts/../../secret",
      "playtest://runs/run_abcd1234/artifacts/art_%2e%2e%2f",
      "file:///etc/passwd",
      "playtest://other/run_abcd1234/report",
      "playtest://runs/not-a-run/report",
      "playtest://runs/run_abcd1234/artifacts/badid",
      "playtest://runs/run_abcd1234/unknown",
    ]) {
      expect(() => parsePlaytestUri(bad), bad).toThrow(/forbidden/);
    }
  });
});
