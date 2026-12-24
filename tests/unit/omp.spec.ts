import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ompJsonStream,
  resolveOmpCommand,
  runOmpJson,
} from "../../src/policies/providers/omp-rpc.js";
import { OmpDecisionProvider, type OmpDecisionOptions } from "../../src/policies/providers/omp-decision.js";
import { ProviderError, type BoundedObservationContext } from "../../src/policies/providers/provider.js";
import { buildDecisionSystemPrompt } from "../../src/policies/providers/openai-compat.js";
import { removeDir, sleep, tempDir } from "../helpers.js";

const dirs: string[] = [];
const originalBin = process.env.GAMETESTER_OMP_BIN;
const originalArgs = process.env.GAMETESTER_OMP_ARGS;

function writeScript(name: string, source: string): string {
  const dir = tempDir("gqa-omp-");
  dirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, source, "utf-8");
  return file;
}

function useScript(file: string): void {
  process.env.GAMETESTER_OMP_BIN = process.execPath;
  process.env.GAMETESTER_OMP_ARGS = JSON.stringify([file]);
}

afterEach(() => {
  if (originalBin === undefined) delete process.env.GAMETESTER_OMP_BIN;
  else process.env.GAMETESTER_OMP_BIN = originalBin;
  if (originalArgs === undefined) delete process.env.GAMETESTER_OMP_ARGS;
  else process.env.GAMETESTER_OMP_ARGS = originalArgs;
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function observationContext(overrides: Partial<BoundedObservationContext> = {}): BoundedObservationContext {
  return {
    runId: "run_test",
    goal: "Reach the menu",
    stepIndex: 0,
    maxSteps: 5,
    allowReload: false,
    allowedActions: ["tap", "wait"],
    observation: {
      observationId: "obs_000001",
      seq: 0,
      url: "http://127.0.0.1:3000/",
      title: "Game",
      textSummary: "Menu",
      probe: null,
      viewportCss: { width: 1440, height: 900 },
    },
    memory: { currentScreen: "", knownControls: [], lastSteps: [], findings: [] },
    screenshotDataUrl: null,
    ...overrides,
  };
}

function readLog(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function inbound(logFile: string): Array<Record<string, unknown>> {
  return readLog(logFile)
    .map((entry) => entry.in)
    .filter((frame): frame is Record<string, unknown> => typeof frame === "object" && frame !== null);
}

async function waitForLog(
  file: string,
  predicate: (entries: Array<Record<string, unknown>>) => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate(readLog(file))) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for mock log condition in ${file}`);
    await sleep(25);
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Protocol-faithful mock OMP RPC server. Emits the documented ready frame,
 * answers set commands, acknowledges prompts at admission, streams assistant
 * text, then reports completion through prompt_result/session_settled.
 */
const MOCK_RPC_SCRIPT = String.raw`
import fs from "node:fs";
import readline from "node:readline";

const behavior = process.env.MOCK_BEHAVIOR || "normal";
const logFile = process.env.MOCK_LOG || "";
const stateFile = process.env.MOCK_STATE || "";
const secret = process.env.MOCK_SECRET || "";

function append(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function emitSplit(line, delay) {
  const buf = Buffer.from(line, "utf8");
  const marker = Buffer.from("\u2713", "utf8");
  const idx = buf.indexOf(marker);
  const cut = idx >= 0 ? idx + 1 : Math.max(1, Math.floor(buf.length / 2));
  process.stdout.write(buf.subarray(0, cut));
  setTimeout(() => process.stdout.write(buf.subarray(cut)), delay);
}

const READY = {
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
};

if (secret) process.stderr.write("mock stderr leaked secret " + secret + "\n");

if (behavior === "exit-before-ready") {
  process.stderr.write("mock startup failure before ready\n");
  process.exit(3);
}
if (behavior === "hang-startup") {
  setInterval(() => {}, 1000);
} else if (behavior === "bad-protocol") {
  send({ type: "ready", protocolVersion: 2, supportedProtocolVersions: [2] });
  setInterval(() => {}, 1000);
} else if (behavior === "bad-supported") {
  send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [2, 3] });
  setInterval(() => {}, 1000);
} else {
  append({ pid: process.pid, out: "ready", argv: process.argv.slice(2) });
  send(READY);
}

function decisionContent(promptCount) {
  if (behavior === "invalid-output") return "not json at all";
  if (behavior === "two-decisions" && promptCount > 1) {
    return JSON.stringify({ plan: [], done: true, confidence: 0.9 });
  }
  return JSON.stringify({
    plan: [{ action: { kind: "wait", durationMs: 120 }, description: "wait \u2713" }],
    done: false,
    confidence: 0.8,
  });
}

function usageFor() {
  if (behavior === "no-usage" || behavior === "deltas-only") return undefined;
  if (behavior === "flat-usage") {
    return { promptTokens: 7, completionTokens: 3, cacheReadTokens: 1, costUsd: 0.25 };
  }
  return {
    input: 10,
    output: 5,
    cacheRead: 2,
    cacheWrite: 0,
    totalTokens: 17,
    cost: { input: 0.0001, output: 0.0002, cacheRead: 0.00001, cacheWrite: 0, total: 0.0012 },
  };
}

function messageEndFrame(content) {
  const usage = usageFor();
  const message = { role: "assistant", content: [{ type: "text", text: content }] };
  const frame = { type: "message_end", messageId: "m1", message };
  if (usage && behavior === "flat-usage") frame.usage = usage;
  else if (usage) message.usage = usage;
  return frame;
}

function emitDeltas(content) {
  const first = content.slice(0, 12);
  const second = content.slice(12);
  send({
    type: "message_update",
    messageId: "m1",
    assistantMessageEvent: { type: "text_delta", delta: first },
    message: { role: "assistant", content: [] },
  });
  send({
    type: "message_update",
    messageId: "m1",
    assistantMessageEvent: { type: "text_delta", delta: second },
    message: { role: "assistant", content: [] },
  });
}

function completeNormal(req, content) {
  emitDeltas(content);
  send(messageEndFrame(content));
  send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: true });
  send({ type: "session_settled" });
}

const rl = readline.createInterface({ input: process.stdin });
let promptCount = 0;

rl.on("line", (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (!req || typeof req !== "object") return;
  append({ pid: process.pid, in: req });
  const type = req.type;

  if (type === "set_auto_retry" || type === "set_cache_warming") {
    if (behavior === "fail-config" && type === "set_auto_retry") {
      send({ id: req.id, type: "response", command: type, success: false, error: "config command denied", code: "config_error" });
      return;
    }
    send({ id: req.id, type: "response", command: type, success: true, data: {} });
    return;
  }

  if (type === "abort") {
    setTimeout(() => process.exit(0), 5);
    return;
  }

  if (type !== "prompt") {
    send({ id: req.id, type: "response", command: type, success: false, error: "unknown command" });
    return;
  }

  promptCount += 1;
  const content = decisionContent(promptCount);

  if (behavior === "malformed-response") {
    send({ id: req.id, type: "response", command: "prompt" });
    return;
  }
  if (behavior === "result-before-response") {
    send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: true });
    return;
  }
  if (behavior === "response-failure") {
    const frame = { id: req.id, type: "response", command: "prompt", success: false, error: "prompt rejected by mock" };
    if (process.env.MOCK_RESPONSE_CODE) frame.code = process.env.MOCK_RESPONSE_CODE;
    send(frame);
    return;
  }
  if (behavior === "agent-not-invoked") {
    send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
    return;
  }
  if (behavior === "prompt-result-error") {
    send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    const err = {
      message: "upstream provider failed",
      provider: "mock",
      model: "mock/model",
      httpStatus: Number(process.env.MOCK_HTTP_STATUS || "503"),
      retryable: true,
    };
    if (process.env.MOCK_ERROR_CODE) err.code = process.env.MOCK_ERROR_CODE;
    send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "error", error: err, sessionSettled: true });
    return;
  }
  if (behavior === "prompt-aborted") {
    send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "aborted", sessionSettled: true });
    return;
  }
  if (behavior === "timeout-once" && stateFile && !fs.existsSync(stateFile)) {
    fs.writeFileSync(stateFile, "hung");
    send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    return;
  }
  if (behavior === "hang-prompt" || behavior === "session-never-settled") {
    send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    if (behavior === "session-never-settled") {
      send(messageEndFrame(content));
      send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: false });
    }
    return;
  }

  send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });

  if (behavior === "crash-after-admit") {
    setTimeout(() => process.exit(2), 10);
    return;
  }
  if (behavior === "session-unsettled") {
    send(messageEndFrame(content));
    send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: false });
    setTimeout(() => send({ type: "session_settled" }), 120);
    return;
  }
  if (behavior === "deltas-only") {
    const first = content.slice(0, 14);
    const second = content.slice(14);
    const line1 = JSON.stringify({
      type: "message_update",
      messageId: "m1",
      assistantMessageEvent: { type: "text_delta", delta: first },
      message: { role: "assistant", content: [] },
    }) + "\n";
    emitSplit(line1, 20);
    setTimeout(() => {
      send({
        type: "message_update",
        messageId: "m1",
        assistantMessageEvent: { type: "text_delta", delta: second },
        message: { role: "assistant", content: [] },
      });
      send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: true });
      send({ type: "session_settled" });
    }, 60);
    return;
  }
  if (behavior === "split-utf8") {
    process.stdout.write("not valid json\n");
    send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });
    send({ id: "wrong-id", type: "response", command: "prompt", success: false, error: "wrong request" });
    send({ id: req.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    send({ id: "other", type: "prompt_result", agentInvoked: true, status: "error", error: { message: "wrong" }, sessionSettled: true });
    const deltaLine = JSON.stringify({
      type: "message_update",
      messageId: "m1",
      assistantMessageEvent: { type: "text_delta", delta: content.slice(0, 12) },
      message: { role: "assistant", content: [] },
    }) + "\n";
    emitSplit(deltaLine, 20);
    setTimeout(() => {
      send({
        type: "message_update",
        messageId: "m1",
        assistantMessageEvent: { type: "text_delta", delta: content.slice(12) },
        message: { role: "assistant", content: [] },
      });
      emitSplit(JSON.stringify(messageEndFrame(content)) + "\n", 20);
    }, 40);
    setTimeout(() => {
      send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "completed", sessionSettled: true });
      send({ type: "message_end", messageId: "late", message: { role: "assistant", content: [{ type: "text", text: "LATE TEXT" }] } });
      send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "error", error: { message: "late" }, sessionSettled: true });
      send({ type: "session_settled" });
    }, 120);
    return;
  }
  if (behavior === "late-events") {
    completeNormal(req, content);
    send({ type: "message_end", messageId: "late", message: { role: "assistant", content: [{ type: "text", text: "LATE TEXT" }] } });
    send({ type: "prompt_result", id: req.id, agentInvoked: true, status: "error", error: { message: "late" }, sessionSettled: true });
    return;
  }
  completeNormal(req, content);
});
`;

interface Harness {
  provider: OmpDecisionProvider;
  logs: string[];
  logFile: string;
  dir: string;
}

function makeHarness(behavior: string, options: Partial<OmpDecisionOptions> = {}): Harness {
  const script = writeScript("mock-omp.mjs", MOCK_RPC_SCRIPT);
  useScript(script);
  const dir = tempDir("gqa-omp-log-");
  dirs.push(dir);
  const logFile = path.join(dir, "rpc.log");
  const logs: string[] = [];
  const provider = new OmpDecisionProvider({
    timeoutMs: 5000,
    log: (message) => logs.push(message),
    ...options,
    env: {
      ...options.env,
      MOCK_BEHAVIOR: behavior,
      MOCK_LOG: logFile,
    },
  });
  return { provider, logs, logFile, dir };
}

describe("OMP JSON analysis adapter", () => {
  it("parses split JSONL chunks and skips invalid frames", async () => {
    const script = writeScript("json.mjs", `
      process.stdout.write('{"type":"text_delta","del');
      setTimeout(() => {
        process.stdout.write('ta":"hello "}');
        process.stdout.write('\\nnot valid json\\n');
        process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hello world" }] } }) + "\\n");
        process.exit(0);
      }, 30);
    `);
    useScript(script);
    const text = await runOmpJson({ prompt: "ignored", timeoutMs: 5000 });
    expect(text).toBe("hello world");
  });

  it("extracts assistant text from a result frame and counts invalid frames", () => {
    const stream = ompJsonStream();
    stream.write('{"type":"text_delta","delta":"{\\"a\\":');
    stream.write('1}"}\n{bad\n');
    stream.write('{"type":"result","content":"final"}\n');
    expect(stream.finish()).toBe("final");
    expect(stream.invalidFrames()).toBe(1);
  });

  it("times out and kills a hanging process", async () => {
    const script = writeScript("hang.mjs", `setInterval(() => {}, 1000);`);
    useScript(script);
    await expect(runOmpJson({ timeoutMs: 120 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("aborts and kills a hanging process when cancelled", async () => {
    const script = writeScript("hang2.mjs", `setInterval(() => {}, 1000);`);
    useScript(script);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    await expect(runOmpJson({ timeoutMs: 5000, signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
  });
});

describe("resolveOmpCommand", () => {
  it("uses headless isolation flags and the decision system prompt by default in rpc mode", () => {
    delete process.env.GAMETESTER_OMP_BIN;
    delete process.env.GAMETESTER_OMP_ARGS;
    const prompt = buildDecisionSystemPrompt("en");
    const resolved = resolveOmpCommand("rpc", {
      systemPrompt: prompt,
      model: "provider/model",
      thinkingLevel: "low",
      maxCostUsd: 1.5,
    });
    expect(resolved.args).toEqual(
      expect.arrayContaining([
        "--mode",
        "rpc",
        "--no-ui",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-rules",
        "--no-context-files",
        "--no-lsp",
        "--no-title",
        "--offline",
        "--no-tools",
        "--system-prompt",
        prompt,
        "--model",
        "provider/model",
        "--thinking",
        "low",
        "--max-cost",
        "1.5",
      ]),
    );
    expect(resolved.args).not.toContain("--tools");
  });

  it("keeps analysis mode read-only and preserves test overrides", () => {
    delete process.env.GAMETESTER_OMP_BIN;
    delete process.env.GAMETESTER_OMP_ARGS;
    const analysis = resolveOmpCommand("json");
    expect(analysis.args).toEqual(expect.arrayContaining(["--no-tools", "--tools", "read,grep,glob", "--mode", "json", "--no-session"]));

    process.env.GAMETESTER_OMP_BIN = process.execPath;
    process.env.GAMETESTER_OMP_ARGS = JSON.stringify(["mock.mjs", "--custom"]);
    const overridden = resolveOmpCommand("rpc", { systemPrompt: "ignored", model: "x/y" });
    expect(overridden.command).toBe(process.execPath);
    expect(overridden.args).toEqual(["mock.mjs", "--custom", "--mode", "rpc"]);
  });
});

describe("OmpDecisionProvider (real OMP RPC protocol)", () => {
  it("waits for ready, configures the session, then admits and completes a prompt", async () => {
    const { provider, logFile } = makeHarness("normal");
    try {
      const decision = await provider.decide(observationContext());
      expect(decision.plan[0]?.action).toEqual({ kind: "wait", durationMs: 120 });
      expect(decision.plan[0]?.description).toBe("wait ✓");
      expect(decision.done).toBe(false);
      expect(decision.confidence).toBe(0.8);
      expect(decision.usage).toEqual({
        modelCalls: 1,
        inputBytes: expect.any(Number),
        promptTokens: 10,
        completionTokens: 5,
        cacheReadTokens: 2,
        costUsd: 0.0012,
      });
      const frames = inbound(logFile);
      expect(frames.map((f) => f.type)).toEqual([
        "set_auto_retry",
        "set_cache_warming",
        "prompt",
      ]);
      expect(frames[0]).toMatchObject({ enabled: false });
      expect(frames[1]).toMatchObject({ mode: "off" });
      const prompt = frames[2]!;
      expect(typeof prompt.id).toBe("string");
      expect(typeof prompt.message).toBe("string");
      expect(prompt).not.toHaveProperty("method");
      expect(prompt).not.toHaveProperty("params");
      expect(JSON.stringify(frames)).not.toContain("decide");
    } finally {
      provider.dispose();
    }
  });

  it("keeps one persistent child across decisions and never treats admission as completion", async () => {
    const { provider, logFile } = makeHarness("two-decisions");
    try {
      const first = await provider.decide(observationContext());
      expect(first.done).toBe(false);
      expect(first.plan[0]?.action).toEqual({ kind: "wait", durationMs: 120 });
      // The mock completes the prompt asynchronously after admission; resolving
      // only here proves admission alone did not finish the decision.
      const second = await provider.decide(observationContext({ stepIndex: 1 }));
      expect(second.done).toBe(true);
      expect(second.plan).toEqual([]);
      const entries = readLog(logFile);
      const readyEntries = entries.filter((e) => e.out === "ready");
      expect(readyEntries).toHaveLength(1);
      const pids = new Set(entries.map((e) => e.pid));
      expect(pids.size).toBe(1);
      const prompts = inbound(logFile).filter((f) => f.type === "prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[0]!.id).not.toBe(prompts[1]!.id);
    } finally {
      provider.dispose();
    }
  });

  it("handles split UTF-8 JSONL chunks, malformed frames, duplicates, wrong ids and late events", async () => {
    const { provider } = makeHarness("split-utf8");
    try {
      const decision = await provider.decide(observationContext());
      expect(decision.plan[0]?.description).toBe("wait ✓");
      expect(decision.done).toBe(false);
      expect(decision.usage).toMatchObject({ modelCalls: 1, promptTokens: 10, completionTokens: 5, costUsd: 0.0012 });
    } finally {
      provider.dispose();
    }
  });

  it("collects assistant text from streamed deltas when message_end is absent", async () => {
    const { provider } = makeHarness("deltas-only");
    try {
      const decision = await provider.decide(observationContext());
      expect(decision.plan[0]?.description).toBe("wait ✓");
      expect(decision.usage).toMatchObject({ modelCalls: 1, costUsd: null });
    } finally {
      provider.dispose();
    }
  });

  it("ignores late events emitted after completion", async () => {
    const { provider } = makeHarness("late-events");
    try {
      const decision = await provider.decide(observationContext());
      expect(decision.plan[0]?.description).toBe("wait ✓");
      expect(decision.note).not.toBe("invalid_model_output");
    } finally {
      provider.dispose();
    }
  });

  it("waits for session_settled when prompt_result reports sessionSettled=false", async () => {
    const { provider } = makeHarness("session-unsettled");
    try {
      const started = Date.now();
      const decision = await provider.decide(observationContext());
      const elapsed = Date.now() - started;
      expect(decision.plan[0]?.description).toBe("wait ✓");
      expect(elapsed).toBeGreaterThanOrEqual(90);
    } finally {
      provider.dispose();
    }
  });

  it("bounds waiting for session_settled with the decision timeout", async () => {
    const { provider } = makeHarness("session-never-settled", { timeoutMs: 200 });
    try {
      await expect(provider.decide(observationContext())).rejects.toMatchObject({ code: "timeout" });
    } finally {
      provider.dispose();
    }
  });

  it("returns invalid_model_output instead of throwing on schema errors", async () => {
    const { provider } = makeHarness("invalid-output");
    try {
      const decision = await provider.decide(observationContext());
      expect(decision.plan).toEqual([]);
      expect(decision.done).toBe(false);
      expect(decision.note).toBe("invalid_model_output");
    } finally {
      provider.dispose();
    }
  });

  it("forwards image content in the documented shape and rejects unsupported data URLs", async () => {
    const { provider, logFile } = makeHarness("normal");
    try {
      const image = "data:image/png;base64,iVBORw0KGgo=";
      await provider.decide(observationContext({ screenshotDataUrl: image }));
      const prompt = inbound(logFile).find((f) => f.type === "prompt");
      expect(prompt?.images).toEqual([{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }]);
      expect(String(prompt?.message)).not.toContain("iVBORw0KGgo=");

      const before = inbound(logFile).length;
      for (const bad of ["not-a-data-url", "data:text/plain;base64,QQ==", "data:image/png,raw", "data:image/png;base64,!!!"]) {
        await expect(provider.decide(observationContext({ screenshotDataUrl: bad }))).rejects.toMatchObject({
          code: "unsupported_image",
        });
      }
      expect(inbound(logFile).length).toBe(before);
    } finally {
      provider.dispose();
    }
  });

  it("maps prompt_result error and aborted statuses to distinct ProviderErrors", async () => {
    const failing = makeHarness("prompt-result-error", { env: { MOCK_ERROR_CODE: "rate_limited" } });
    try {
      const err = await failing.provider.decide(observationContext()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ code: "rate_limited", status: 503, retryable: true });
      expect((err as Error).message).toContain("upstream provider failed");
    } finally {
      failing.provider.dispose();
    }

    const costCap = makeHarness("prompt-result-error", {
      maxCostUsd: 2,
      env: { MOCK_ERROR_CODE: "cost_cap", MOCK_HTTP_STATUS: "402" },
    });
    try {
      await expect(costCap.provider.decide(observationContext())).rejects.toMatchObject({
        code: "budget_exhausted",
        status: 402,
      });
    } finally {
      costCap.provider.dispose();
    }

    const costCapNoBudget = makeHarness("prompt-result-error", {
      env: { MOCK_ERROR_CODE: "cost_cap" },
    });
    try {
      await expect(costCapNoBudget.provider.decide(observationContext())).rejects.toMatchObject({
        code: "cost_limit",
      });
    } finally {
      costCapNoBudget.provider.dispose();
    }

    const aborted = makeHarness("prompt-aborted");
    try {
      await expect(aborted.provider.decide(observationContext())).rejects.toMatchObject({ code: "aborted" });
    } finally {
      aborted.provider.dispose();
    }
  });

  it("maps command response failures and malformed responses explicitly", async () => {
    const rejected = makeHarness("response-failure", { env: { MOCK_RESPONSE_CODE: "session_busy" } });
    try {
      await expect(rejected.provider.decide(observationContext())).rejects.toMatchObject({
        code: "session_busy",
        message: "prompt rejected by mock",
      });
    } finally {
      rejected.provider.dispose();
    }

    const noCode = makeHarness("response-failure");
    try {
      await expect(noCode.provider.decide(observationContext())).rejects.toMatchObject({ code: "provider_error" });
    } finally {
      noCode.provider.dispose();
    }

    const malformed = makeHarness("malformed-response");
    try {
      await expect(malformed.provider.decide(observationContext())).rejects.toMatchObject({
        code: "omp_protocol_error",
      });
    } finally {
      malformed.provider.dispose();
    }

    const beforeResponse = makeHarness("result-before-response");
    try {
      await expect(beforeResponse.provider.decide(observationContext())).rejects.toMatchObject({
        code: "omp_protocol_error",
      });
    } finally {
      beforeResponse.provider.dispose();
    }

    const failConfig = makeHarness("fail-config");
    try {
      await expect(failConfig.provider.decide(observationContext())).rejects.toMatchObject({
        code: "config_error",
      });
    } finally {
      failConfig.provider.dispose();
    }

    const agentless = makeHarness("agent-not-invoked");
    try {
      await expect(agentless.provider.decide(observationContext())).rejects.toMatchObject({
        code: "provider_error",
      });
    } finally {
      agentless.provider.dispose();
    }
  });

  it("times out, sends an abort frame, kills the child and uses a fresh session next time", async () => {
    const dir = tempDir("gqa-omp-timeout-");
    dirs.push(dir);
    const stateFile = path.join(dir, "state.txt");
    const { provider, logFile } = makeHarness("timeout-once", {
      timeoutMs: 200,
      env: { MOCK_STATE: stateFile },
    });
    try {
      await expect(provider.decide(observationContext())).rejects.toMatchObject({ code: "timeout" });
      await waitForLog(logFile, (entries) => entries.some((e) => {
        const frame = e.in as Record<string, unknown> | undefined;
        return frame?.type === "abort";
      }));
      const firstPid = readLog(logFile).find((e) => typeof e.pid === "number")!.pid as number;
      const deadline = Date.now() + 3000;
      while (processAlive(firstPid) && Date.now() < deadline) await sleep(25);
      expect(processAlive(firstPid)).toBe(false);

      const decision = await provider.decide(observationContext());
      expect(decision.plan[0]?.description).toBe("wait ✓");
      const entries = readLog(logFile);
      const promptPids = entries
        .filter((e) => (e.in as Record<string, unknown> | undefined)?.type === "prompt")
        .map((e) => e.pid);
      expect(promptPids).toHaveLength(2);
      expect(promptPids[1]).not.toBe(firstPid);
      expect(entries.filter((e) => e.out === "ready")).toHaveLength(2);
    } finally {
      provider.dispose();
    }
  });

  it("aborts on AbortSignal, sends abort and kills the child", async () => {
    const { provider, logFile } = makeHarness("hang-prompt", { timeoutMs: 5000 });
    try {
      const controller = new AbortController();
      const decision = provider.decide(observationContext(), controller.signal);
      await waitForLog(logFile, (entries) => entries.some((e) => {
        const frame = e.in as Record<string, unknown> | undefined;
        return frame?.type === "prompt";
      }));
      controller.abort();
      await expect(decision).rejects.toMatchObject({ code: "aborted" });
      await waitForLog(logFile, (entries) => entries.some((e) => {
        const frame = e.in as Record<string, unknown> | undefined;
        return frame?.type === "abort";
      }));
      const pid = readLog(logFile).find((e) => typeof e.pid === "number")!.pid as number;
      const deadline = Date.now() + 3000;
      while (processAlive(pid) && Date.now() < deadline) await sleep(25);
      expect(processAlive(pid)).toBe(false);
    } finally {
      provider.dispose();
    }
  });

  it("classifies process crash, startup exit and invalid protocol distinctly", async () => {
    const crashed = makeHarness("crash-after-admit");
    try {
      await expect(crashed.provider.decide(observationContext())).rejects.toMatchObject({ code: "omp_exit" });
    } finally {
      crashed.provider.dispose();
    }

    const exitEarly = makeHarness("exit-before-ready");
    try {
      const err = await exitEarly.provider.decide(observationContext()).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "omp_unavailable" });
      expect((err as Error).message).toContain("mock startup failure before ready");
    } finally {
      exitEarly.provider.dispose();
    }

    const badProtocol = makeHarness("bad-protocol");
    try {
      await expect(badProtocol.provider.decide(observationContext())).rejects.toMatchObject({
        code: "omp_protocol_error",
      });
    } finally {
      badProtocol.provider.dispose();
    }

    const badSupported = makeHarness("bad-supported");
    try {
      await expect(badSupported.provider.decide(observationContext())).rejects.toMatchObject({
        code: "omp_protocol_error",
      });
    } finally {
      badSupported.provider.dispose();
    }

    const startupTimeout = makeHarness("hang-startup", { startupTimeoutMs: 150 });
    try {
      const err = await startupTimeout.provider.decide(observationContext()).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "omp_startup_timeout" });
    } finally {
      startupTimeout.provider.dispose();
    }
  });

  it("dispose is idempotent, clears pending work, and redacts env secrets from logs", async () => {
    const pending = makeHarness("hang-prompt", {
      timeoutMs: 10_000,
      env: { MOCK_SECRET: "sk-fake-secret-value-12345" },
    });
    const decision = pending.provider.decide(observationContext());
    await waitForLog(pending.logFile, (entries) => entries.some((e) => typeof e.pid === "number"));
    const stderrDeadline = Date.now() + 3000;
    while (!pending.logs.some((line) => line.includes("mock stderr leaked secret")) && Date.now() < stderrDeadline) {
      await sleep(25);
    }
    pending.provider.dispose();
    pending.provider.dispose();
    await expect(decision).rejects.toMatchObject({ code: "aborted" });
    await expect(pending.provider.decide(observationContext())).rejects.toMatchObject({ code: "aborted" });

    const secret = "sk-fake-secret-value-12345";
    expect(pending.logs.join("\n")).not.toContain(secret);
    expect(pending.logs.some((line) => line.includes("mock stderr leaked secret"))).toBe(true);
    const rawLog = fs.readFileSync(pending.logFile, "utf-8");
    expect(rawLog).not.toContain(secret);
    const entries = readLog(pending.logFile);
    const ready = entries.find((e) => e.out === "ready");
    expect(Array.isArray(ready?.argv)).toBe(true);
    expect(JSON.stringify(ready?.argv)).not.toContain(secret);
  });

  it("enforces the model budget gate before spawning or sending", async () => {
    const provider = new OmpDecisionProvider({ timeoutMs: 1000 });
    const input = {
      ...observationContext(),
      modelBudget: { consumeAttempt: () => ({ ok: false as const, reason: "budget_limit" as const, detail: "limit reached" }) },
    };
    await expect(provider.decide(input)).rejects.toMatchObject({ code: "budget_exhausted" });
    expect(provider).toBeInstanceOf(OmpDecisionProvider);
    provider.dispose();
  });

  it("uses flat usage fields and never fabricates cost when absent", async () => {
    const flat = makeHarness("flat-usage");
    try {
      const decision = await flat.provider.decide(observationContext());
      expect(decision.usage).toEqual({
        modelCalls: 1,
        inputBytes: expect.any(Number),
        promptTokens: 7,
        completionTokens: 3,
        cacheReadTokens: 1,
        costUsd: 0.25,
      });
    } finally {
      flat.provider.dispose();
    }

    const noUsage = makeHarness("no-usage");
    try {
      const decision = await noUsage.provider.decide(observationContext());
      expect(decision.usage).toEqual({ modelCalls: 1, inputBytes: expect.any(Number), costUsd: null });
    } finally {
      noUsage.provider.dispose();
    }
  });

  // Opt-in real smoke test: performs a real model request through the local OMP
  // install and may incur cost. Skipped unless GAMETESTER_OMP_REAL_SMOKE=1.
  const realSmoke = process.env.GAMETESTER_OMP_REAL_SMOKE === "1";
  (realSmoke ? it : it.skip)(
    "real OMP decision smoke (opt-in, may incur model cost)",
    async () => {
      const provider = new OmpDecisionProvider({
        timeoutMs: 90_000,
        startupTimeoutMs: 20_000,
        language: "en",
        model: process.env.GAMETESTER_OMP_REAL_MODEL || undefined,
        log: (message) => {
          if (process.env.GAMETESTER_OMP_REAL_LOGS === "1") process.stderr.write(`[omp] ${message}\n`);
        },
      });
      try {
        const decision = await provider.decide(observationContext());
        expect(decision).toBeDefined();
        expect(decision.usage?.modelCalls).toBe(1);
      } finally {
        provider.dispose();
      }
    },
    120_000,
  );
});
