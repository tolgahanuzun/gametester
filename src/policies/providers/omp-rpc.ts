import { spawn, type ChildProcess } from "node:child_process";

export class OmpProcessError extends Error {
  readonly code: string;
  readonly exitCode: number | null;
  constructor(message: string, opts: { code?: string; exitCode?: number | null } = {}) {
    super(message);
    this.name = "OmpProcessError";
    this.code = opts.code ?? "omp_error";
    this.exitCode = opts.exitCode ?? null;
  }
}

export interface OmpCommand {
  command: string;
  args: string[];
  shell: boolean;
}

export interface OmpRpcCommandOptions {
  /** Decision system prompt passed via `--system-prompt` (rpc default mode only). */
  systemPrompt?: string;
  /** `provider/model` passed via `--model` (rpc default mode only). */
  model?: string;
  /** Thinking level passed via `--thinking` (rpc default mode only). */
  thinkingLevel?: string;
  /** Host budget cap (USD) passed via `--max-cost` when finite (rpc default mode only). */
  maxCostUsd?: number | null;
}

/**
 * Headless, isolation-first argv for decision RPC mode (tested with OMP 19.7.0,
 * protocol v1). Decision mode must never grant filesystem/shell/browser/CDP/eval
 * or global-session tools, so every discovery/tool surface is disabled and the
 * decision contract is supplied explicitly as the system prompt.
 */
const RPC_ISOLATION_ARGS = [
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
] as const;

/**
 * Resolve the local OMP executable and argv.
 * GAMETESTER_OMP_BIN/GAMETESTER_OMP_ARGS allow test/alternate installs; when
 * GAMETESTER_OMP_ARGS is set only `--mode <mode>` is appended if missing, so
 * node-based mock scripts keep working. Analysis ("json") mode stays read-only.
 */
export function resolveOmpCommand(mode: "json" | "rpc", options: OmpRpcCommandOptions = {}): OmpCommand {
  const configured = process.env.GAMETESTER_OMP_BIN?.trim();
  const command = configured || (process.platform === "win32" ? "omp.exe" : "omp");
  const rawArgs = process.env.GAMETESTER_OMP_ARGS;
  const hasOverrideArgs = Boolean(rawArgs);
  let baseArgs: string[];
  if (rawArgs) {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      baseArgs = Array.isArray(parsed) && parsed.every((v) => typeof v === "string") ? parsed : [];
    } catch {
      baseArgs = [];
    }
  } else if (mode === "json") {
    // Analysis mode is read-only: only inspect files and grep/glob without loading MCP/LSP/extensions.
    baseArgs = ["--no-tools", "--tools", "read,grep,glob"];
  } else {
    baseArgs = ["--mode", "rpc", ...RPC_ISOLATION_ARGS];
  }
  const hasMode = baseArgs.some((a) => a === "--mode" || a.startsWith("--mode="));
  const args = [...baseArgs];
  if (!hasMode) args.push("--mode", mode);
  if (mode === "json") {
    if (!args.some((a) => a === "--no-session")) args.push("--no-session");
  } else if (!hasOverrideArgs) {
    if (
      options.systemPrompt !== undefined &&
      !args.some((a) => a === "--system-prompt" || a.startsWith("--system-prompt="))
    ) {
      args.push("--system-prompt", options.systemPrompt);
    }
    if (options.model && !args.some((a) => a === "--model" || a.startsWith("--model="))) {
      args.push("--model", options.model);
    }
    if (options.thinkingLevel && !args.some((a) => a === "--thinking" || a.startsWith("--thinking="))) {
      args.push("--thinking", options.thinkingLevel);
    }
    if (
      typeof options.maxCostUsd === "number" &&
      Number.isFinite(options.maxCostUsd) &&
      options.maxCostUsd >= 0 &&
      !args.some((a) => a === "--max-cost" || a.startsWith("--max-cost="))
    ) {
      args.push("--max-cost", String(options.maxCostUsd));
    }
  }
  const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  return { command, args, shell };
}

export function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || !child.pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      }).on("error", () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const rec = message as Record<string, unknown>;
  if (rec.role !== undefined && rec.role !== "assistant") return "";
  const content = rec.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const p = part as Record<string, unknown>;
      return p.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .join("");
}

export interface OmpJsonStream {
  write(chunk: string): void;
  finish(): string;
  invalidFrames(): number;
}

/**
 * Incremental parser for OMP --mode json output. Handles split chunks,
 * malformed frames (skipped and counted), and the common event shapes
 * (text_delta, message_end, agent_end, result, final).
 */
export function ompJsonStream(log?: (message: string) => void): OmpJsonStream {
  let pending = "";
  let raw = "";
  let final = "";
  let deltas = "";
  let invalid = 0;

  function consume(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      invalid++;
      raw += line + "\n";
      return;
    }
    if (!event || typeof event !== "object") {
      invalid++;
      return;
    }
    const ev = event as Record<string, unknown>;
    const update =
      ev.assistantMessageEvent && typeof ev.assistantMessageEvent === "object"
        ? (ev.assistantMessageEvent as Record<string, unknown>)
        : ev;
    const type = typeof update.type === "string" ? update.type : typeof ev.type === "string" ? ev.type : "";
    if (type === "text_delta" || type === "text") {
      const delta = update.delta ?? update.text;
      if (typeof delta === "string") deltas += delta;
      return;
    }
    if (type === "message_end" || type === "agent_end") {
      const msg = messageText(ev.message);
      if (msg) final = msg;
      if (type === "agent_end" && Array.isArray(ev.messages)) {
        for (const m of ev.messages) {
          const text = messageText(m);
          if (text) final = text;
        }
      }
      return;
    }
    if (type === "result" || type === "final") {
      const value = update.content ?? update.result ?? update.text ?? ev.content ?? ev.result;
      if (typeof value === "string") final = value;
      else if (value && typeof value === "object") final = JSON.stringify(value);
      return;
    }
    if (type === "message" || type === "assistant") {
      const text = messageText(update) || (typeof update.text === "string" ? update.text : "");
      if (text) final = text;
      return;
    }
    if (type === "thinking_delta" || type === "reasoning_delta") {
      const delta = update.delta;
      if (typeof delta === "string" && log) {
        const snippet = delta.replace(/\s+/g, " ").trim();
        if (snippet) log("[thinking] " + snippet.slice(0, 180));
      }
    }
  }

  return {
    write(chunk: string) {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) consume(line);
    },
    finish() {
      if (pending) consume(pending);
      pending = "";
      return final || deltas || raw.trim();
    },
    invalidFrames() {
      return invalid;
    },
  };
}

export interface OmpJsonOptions {
  prompt?: string;
  cwd?: string;
  extraArgs?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}

/**
 * Run the local OMP CLI in read-only JSON mode and return its assistant text.
 * The child process tree is killed on timeout or abort.
 */
export function runOmpJson(options: OmpJsonOptions = {}): Promise<string> {
  const resolved = resolveOmpCommand("json");
  const args = [...resolved.args, ...(options.extraArgs ?? [])];
  if (options.prompt !== undefined) args.push(options.prompt);
  return new Promise<string>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(resolved.command, args, {
        cwd: options.cwd,
        shell: resolved.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...options.env },
        detached: process.platform !== "win32",
      });
    } catch (err) {
      reject(new OmpProcessError(`Failed to launch OMP CLI: ${err instanceof Error ? err.message : String(err)}`, { code: "omp_launch" }));
      return;
    }
    const stream = ompJsonStream(options.log);
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      reject(new OmpProcessError(`OMP CLI timed out after ${options.timeoutMs ?? 120000} ms`, { code: "timeout" }));
    }, options.timeoutMs ?? 120_000);
    timer.unref?.();
    const onAbort = () => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      reject(new OmpProcessError("OMP CLI cancelled", { code: "aborted" }));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => stream.write(chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      options.log?.(chunk.trimEnd());
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(new OmpProcessError(`Failed to launch OMP CLI: ${err.message}`, { code: "omp_launch" }));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const text = stream.finish();
      if (code !== 0 && !text.trim()) {
        reject(new OmpProcessError(
          `OMP CLI exited with code ${code}: ${stderr.slice(0, 300)}`,
          { code: "omp_exit", exitCode: code },
        ));
        return;
      }
      resolve(text);
    });
  });
}
