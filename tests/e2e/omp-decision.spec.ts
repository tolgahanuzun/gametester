import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import {
  FIXTURES_DIR,
  removeDir,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];
const originalBin = process.env.GAMETESTER_OMP_BIN;
const originalArgs = process.env.GAMETESTER_OMP_ARGS;

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  if (originalBin === undefined) delete process.env.GAMETESTER_OMP_BIN;
  else process.env.GAMETESTER_OMP_BIN = originalBin;
  if (originalArgs === undefined) delete process.env.GAMETESTER_OMP_ARGS;
  else process.env.GAMETESTER_OMP_ARGS = originalArgs;
});

/** Mock OMP RPC server speaking the documented protocol (ready + prompt_result). */
const MOCK_RPC = String.raw`
import fs from "node:fs";
import readline from "node:readline";

const logFile = process.env.MOCK_LOG;
let promptCount = 0;

function log(entry) {
  fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

log({ pid: process.pid, out: "ready" });
send({
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
});

function decisionContent() {
  if (promptCount === 1) {
    return JSON.stringify({
      plan: [{ action: { kind: "tap", at: { x: 0.5, y: 0.3653 } }, description: "tap start game" }],
      done: false,
      confidence: 0.9,
    });
  }
  return JSON.stringify({ plan: [], done: true, confidence: 0.9 });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (!req || typeof req !== "object") return;
  log({ pid: process.pid, in: req });
  if (req.type === "set_auto_retry" || req.type === "set_cache_warming") {
    send({ id: req.id, type: "response", command: req.type, success: true, data: {} });
    return;
  }
  if (req.type === "abort") return;
  if (req.type !== "prompt") {
    send({ id: req.id, type: "response", command: req.type, success: false, error: "unknown command" });
    return;
  }
  promptCount += 1;
  const content = decisionContent();
  send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
  send({
    type: "message_update",
    messageId: "m1",
    assistantMessageEvent: { type: "text_delta", delta: content.slice(0, 16) },
    message: { role: "assistant", content: [] },
  });
  send({
    type: "message_update",
    messageId: "m1",
    assistantMessageEvent: { type: "text_delta", delta: content.slice(16) },
    message: { role: "assistant", content: [] },
  });
  send({
    type: "message_end",
    messageId: "m1",
    message: { role: "assistant", content: [{ type: "text", text: content }] },
  });
  send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: true });
  send({ type: "session_settled" });
});
`;

describe("OMP decision pilot through the worker", () => {
  it("uses one persistent omp --mode rpc session per run and validates actions in the worker", async () => {
    const dir = tempDir("gqa-omp-e2e-");
    const logFile = path.join(dir, "rpc.log");
    const script = path.join(dir, "mock-omp-rpc.mjs");
    fs.writeFileSync(script, MOCK_RPC, "utf-8");
    process.env.GAMETESTER_OMP_BIN = process.execPath;
    process.env.GAMETESTER_OMP_ARGS = JSON.stringify([script]);
    process.env.MOCK_LOG = logFile;
    cleanups.push(() => {
      delete process.env.MOCK_LOG;
    });

    const service = new PlaytestService({ dataDir: dir });
    const manifest = {
      version: 1,
      projectId: "omp-decision",
      name: "OMP Decision Pilot",
      model: { provider: "omp", timeoutMs: 5000 },
      presets: [
        { id: "explore", maxWallMs: 30000, maxActions: 10, maxModelCalls: 3, maxArtifactBytes: 25000000, maxIdleMs: 15000 },
      ],
      targets: [{ id: "dom-menu", type: "static-dir", dir: path.join(FIXTURES_DIR, "dom-menu-game"), entry: "index.html" }],
      scenarios: [
        { id: "explore-omp", targetId: "dom-menu", mode: "explore", profile: "desktop", preset: "explore", goal: "Reach level 2" },
      ],
    };
    const manifestPath = path.join(dir, "manifest.yaml");
    fs.writeFileSync(manifestPath, YAML.stringify(manifest));
    service.registerProject(manifestPath);
    const worker: WorkerHandle = startTestWorker(dir);
    cleanups.push(async () => {
      await worker.stop();
      service.close();
      removeDir(dir);
    });

    const started = service.startRun({ projectId: "omp-decision", scenarioId: "explore-omp" });
    const run = await waitForTerminal(service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.modelCallsCount).toBe(2);
    expect(run.actionsCount).toBe(1);

    const metrics = JSON.parse(
      fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8"),
    ) as {
      modelProvider: string | null;
      modelTokens: {
        prompt?: number;
        completion?: number;
        costUsd: number | null;
        costKind?: string;
        unknownCost?: boolean;
      } | null;
    };
    expect(metrics.modelProvider).toBe("omp");
    // The mock reports no usage/cost, so none may be fabricated (cost is
    // null/unknown and every model call was served locally by the mock).
    if (metrics.modelTokens !== null) {
      expect(metrics.modelTokens.costUsd).toBeNull();
      expect(metrics.modelTokens.prompt ?? 0).toBe(0);
      expect(metrics.modelTokens.completion ?? 0).toBe(0);
      if (metrics.modelTokens.costKind !== undefined) expect(metrics.modelTokens.costKind).toBe("unknown");
    }

    const entries = fs
      .readFileSync(logFile, "utf-8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { pid: number; out?: string; in?: Record<string, unknown> });
    const readyEntries = entries.filter((e) => e.out === "ready");
    expect(readyEntries).toHaveLength(1);
    const prompts = entries.filter((e) => e.in?.type === "prompt");
    expect(prompts).toHaveLength(2);
    expect(new Set(entries.map((e) => e.pid)).size).toBe(1);
    expect(new Set(prompts.map((e) => e.pid)).size).toBe(1);
    const inbound = entries.filter((e) => e.in).map((e) => e.in!);
    expect(inbound.map((f) => f.type)).toEqual([
      "set_auto_retry",
      "set_cache_warming",
      "prompt",
      "prompt",
    ]);
    for (const frame of inbound) {
      expect(frame).not.toHaveProperty("method");
      expect(frame).not.toHaveProperty("params");
    }
  }, 60000);
});
