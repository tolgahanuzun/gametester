import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTerminalState } from "../../src/contracts/run.js";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import {
  CLI_ENTRY,
  registerSample,
  removeDir,
  sleep,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

let dataDir: string;
let service: PlaytestService;
let worker: WorkerHandle;
let client: Client;
let transport: StdioClientTransport;

function parseToolResult(result: Awaited<ReturnType<Client["callTool"]>>): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const content = result.content?.[0];
  if (!content || content.type !== "text") throw new Error("expected text tool result");
  return {
    isError: result.isError === true,
    data: JSON.parse(content.text) as Record<string, unknown>,
  };
}

async function call(name: string, args: Record<string, unknown>) {
  return parseToolResult(await client.callTool({ name, arguments: args }));
}

beforeAll(async () => {
  dataDir = tempDir("gqa-mcp-");
  service = new PlaytestService({ dataDir });
  registerSample(service);
  worker = startTestWorker(dataDir);
  transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", CLI_ENTRY, "--data-dir", dataDir, "mcp", "--transport", "stdio"],
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    stderr: "pipe",
  });
  client = new Client({ name: "gameplay-qa-test", version: "0.1.0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close().catch(() => {});
  await worker.stop();
  service.close();
  removeDir(dataDir);
});

describe("stdio MCP server", () => {
  it("exposes tools and project discovery", async () => {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(
      [
        "cancel_run",
        "describe_project",
        "export_report",
        "export_run_route",
        "get_artifact",
        "get_batch_summary",
        "get_run",
        "list_coverage_records",
        "get_game_map_schema",
        "import_game_map",
        "get_game_map",
        "query_run_map",
        "get_learning_report",
        "get_learning_batch",
        "cancel_learning_batch",
        "list_findings",
        "list_projects",
        "list_test_plans",
        "rerun_failed_in_batch",
        "run_test_plan",
        "start_run",
      ].sort(),
    );
    const projects = await call("list_projects", {});
    expect(projects.isError).toBe(false);
    expect((projects.data["projects"] as Array<{ projectId: string }>).some((p) => p.projectId === "fixtures")).toBe(true);

    const described = await call("describe_project", { projectId: "fixtures" });
    expect(described.isError).toBe(false);
    expect(described.data["projectId"]).toBe("fixtures");
    expect((described.data["scenarios"] as unknown[]).length).toBeGreaterThan(5);
    expect((described.data["targets"] as Array<{ dir?: string; url?: string }>).every((t) => !t.dir || !t.dir.includes(":"))).toBe(true);
  });

  it("runs the full start_run -> get_run -> list_findings -> get_artifact -> resource flow", async () => {
    const started = await call("start_run", {
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      idempotencyKey: "mcp-flow-1",
    });
    expect(started.isError).toBe(false);
    expect(started.data["created"]).toBe(true);
    const runId = String(started.data["runId"]);

    // duplicate idempotency key with same payload returns the same run
    const duplicate = await call("start_run", {
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      idempotencyKey: "mcp-flow-1",
    });
    expect(duplicate.isError).toBe(false);
    expect(duplicate.data["created"]).toBe(false);
    expect(duplicate.data["runId"]).toBe(runId);

    // same key with different payload -> conflict
    const conflict = await call("start_run", {
      projectId: "fixtures",
      scenarioId: "dom-menu-mobile",
      idempotencyKey: "mcp-flow-1",
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.data["code"]).toBe("conflict");

    // poll get_run until terminal
    let runState = "";
    for (let i = 0; i < 200; i++) {
      const got = await call("get_run", { runId });
      expect(got.isError).toBe(false);
      const run = got.data["run"] as { state: string; verdict: string | null };
      runState = run.state;
      if (isTerminalState(runState as never)) {
        expect(run.verdict).toBe("passed");
        break;
      }
      await sleep(150);
    }
    expect(runState).toBe("completed");

    const findings = await call("list_findings", { runId, limit: 50 });
    expect(findings.isError).toBe(false);
    expect(findings.data["findings"]).toEqual([]);
    expect(findings.data["nextCursor"]).toBeNull();

    const exported = await call("export_report", { runId });
    expect(exported.isError).toBe(false);
    expect(fs.existsSync(String(exported.data["zipPath"]))).toBe(true);
    expect(String(exported.data["reportMarkdown"])).toContain("## 1. Status / Build / Profile");
    const zipArtifactId = String(exported.data["artifactId"]);

    const zipArtifact = await call("get_artifact", { runId, artifactId: zipArtifactId });
    expect(zipArtifact.isError).toBe(false);
    expect(zipArtifact.data["kind"]).toBe("zip");
    expect((zipArtifact.data["preview"] as { type: string }).type).toBe("none");

    const artifacts = service.store.listArtifacts(runId);
    const thumb = artifacts.find((a) => a.kind === "thumbnail");
    expect(thumb).toBeTruthy();
    const thumbArtifact = await call("get_artifact", { runId, artifactId: thumb!.artifactId });
    expect(thumbArtifact.isError).toBe(false);
    const preview = thumbArtifact.data["preview"] as { type: string; dataUri?: string };
    expect(preview.type).toBe("image");
    expect(preview.dataUri).toMatch(/^data:image\/(webp|jpeg);base64,/);

    // resource reads
    const reportRes = await client.readResource({ uri: `playtest://runs/${runId}/report` });
    const reportContent = reportRes.contents[0] as { text?: string; mimeType?: string };
    expect(reportContent.mimeType).toBe("text/markdown");
    expect(reportContent.text).toContain("AI Game Playtest Report");

    const findingsRes = await client.readResource({ uri: `playtest://runs/${runId}/findings` });
    const findingsContent = findingsRes.contents[0] as { text?: string };
    expect(Array.isArray(JSON.parse(findingsContent.text ?? "null"))).toBe(true);

    const artifactRes = await client.readResource({ uri: String(thumbArtifact.data["uri"]) });
    const artifactContent = artifactRes.contents[0] as { blob?: string; mimeType?: string };
    expect(["image/webp", "image/jpeg"]).toContain(artifactContent.mimeType);
    expect((artifactContent.blob ?? "").length).toBeGreaterThan(100);

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toContain(
      "playtest://runs/{runId}/artifacts/{artifactId}",
    );
  }, 60000);

  it("forbids unregistered artifacts, traversal URIs and cross-run artifact access", async () => {
    const runId = service.store.listRuns({ limit: 1 })[0]!.runId;
    const badId = await call("get_artifact", { runId, artifactId: "../secret" });
    expect(badId.isError).toBe(true);
    expect(badId.data["code"]).toBe("forbidden");

    const unregistered = await call("get_artifact", { runId, artifactId: "art_doesnotexist" });
    expect(unregistered.isError).toBe(true);
    expect(unregistered.data["code"]).toBe("forbidden");

    // An artifact registered to one run must not be readable through another run.
    const ownArtifact = service.store.listArtifacts(runId)[0]!;
    const other = service.startRun({ projectId: "fixtures", scenarioId: "dom-menu-smoke" });
    const crossRun = await call("get_artifact", {
      runId: other.run.runId,
      artifactId: ownArtifact.artifactId,
    });
    expect(crossRun.isError).toBe(true);
    expect(crossRun.data["code"]).toBe("forbidden");
    await expect(
      client.readResource({
        uri: `playtest://runs/${other.run.runId}/artifacts/${ownArtifact.artifactId}`,
      }),
    ).rejects.toThrow(/forbidden/i);

    await expect(
      client.readResource({ uri: `playtest://runs/${runId}/artifacts/..%2F..%2Fsecret` }),
    ).rejects.toThrow(/forbidden/i);
    await expect(
      client.readResource({ uri: `playtest://runs/${runId}/artifacts/art_doesnotexist` }),
    ).rejects.toThrow(/forbidden/i);
    await expect(
      client.readResource({ uri: `playtest://runs/${runId}/report?token=x` }),
    ).rejects.toThrow(/forbidden/i);
  });

  it("returns worker_unavailable when no worker is alive", async () => {
    await worker.stop();
    await sleep(100);
    const result = await call("start_run", {
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      idempotencyKey: "mcp-no-worker",
    });
    expect(result.isError).toBe(true);
    expect(result.data["code"]).toBe("worker_unavailable");
  });
});
