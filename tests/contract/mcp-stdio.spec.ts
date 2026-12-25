import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { CLI_ENTRY, removeDir, sleep, tempDir } from "../helpers.js";

interface StdioResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runStdioSession(dataDir: string): Promise<StdioResult> {
  const { promise, resolve, reject } = Promise.withResolvers<StdioResult>();
  const child = spawn(process.execPath, ["--import", "tsx", CLI_ENTRY, "--data-dir", dataDir, "mcp"], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
  let stdout = "";
  let stderr = "";
  let responded = false;
  const timer = setTimeout(() => {
    if (!responded) {
      child.kill();
      reject(new Error(`MCP stdio session timed out; stderr=${stderr}`));
    }
  }, 20000);
  child.stdout.on("data", (d: Buffer) => {
    stdout += d.toString("utf-8");
    const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
    if (lines.some((l) => l.includes('"id":2'))) {
      responded = true;
      child.kill();
    }
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf-8");
  });
  child.on("error", (err) => {
    clearTimeout(timer);
    reject(err);
  });
  child.on("exit", (code) => {
    clearTimeout(timer);
    resolve({ stdout, stderr, code: code ?? 0 });
  });

  const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stdio-purity-test", version: "1.0.0" },
    },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  return promise;
}

describe("MCP stdio stdout contract", () => {
  it("writes only JSON-RPC lines to stdout and logs to stderr", async () => {
    const dir = tempDir("gqa-mcp-stdio-");
    try {
      const result = await runStdioSession(dir);
      const lines = result.stdout.split("\n").filter((l) => l.trim().length > 0);
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(parsed["jsonrpc"]).toBe("2.0");
        expect(typeof parsed["id"]).toBe("number");
      }
      const byId = new Map<number, Record<string, unknown>>();
      for (const line of lines) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        byId.set(Number(parsed["id"]), parsed);
      }
      const init = byId.get(1) as { result?: { serverInfo?: { name?: string } } };
      expect(init.result?.serverInfo?.name).toBe("gameplay-qa");
      const tools = byId.get(2) as { result?: { tools?: Array<{ name: string }> } };
      expect(tools.result?.tools?.length).toBe(21);
      expect(tools.result?.tools?.map((tool)=>tool.name)).toContain("query_run_map");
      expect(result.stderr).toContain("[gameplay-qa mcp]");
      // Give the child a moment to finish exiting after kill.
      await sleep(10);
    } finally {
      removeDir(dir);
    }
  }, 30000);
});
