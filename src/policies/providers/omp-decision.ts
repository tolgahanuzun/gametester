import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  ProviderError,
  type BoundedObservationContext,
  type ModelDecision,
  type ModelProvider,
} from "./provider.js";
import {
  buildDecisionSystemPrompt,
  buildDecisionUserText,
  parseModelOutput,
} from "./openai-compat.js";
import { killProcessTree, resolveOmpCommand } from "./omp-rpc.js";

/**
 * OMP decision provider speaking the documented OMP RPC protocol v1
 * (tested against `omp v19.7.0`, see `.pi-guard-cache/omp-rpc.md` / docs/omp-rpc.md).
 *
 * Wire model: on startup OMP writes `{ type: "ready", protocolVersion: 1, ... }`.
 * Inbound commands are `{ id?, type: ... }`; normal commands answer with a
 * correlated `{ id, type: "response", command, success, data? | error? }`.
 * `prompt` is acknowledged at admission (not completion) and a later
 * `{ type: "prompt_result", id, status, sessionSettled }` frame reports how the
 * turn ended; `session_settled` closes busy stretches. Assistant text arrives
 * in `message_update` / `message_end` frames. This provider never uses
 * JSON-RPC methods such as `decide`; they do not exist in OMP RPC.
 *
 * One persistent child is kept across decisions; timeout/abort/crash retires
 * the child so the next decision starts a clean session.
 */
export interface OmpDecisionOptions {
  language?: "tr" | "en";
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  /** `provider/model` passed to `--model` when set (default installs only). */
  model?: string;
  /** Thinking level passed to `--thinking` when set (default installs only). */
  thinkingLevel?: string;
  /** Host budget cap in USD; passed to `--max-cost` when finite. */
  maxCostUsd?: number | null;
  /** Upper bound for the startup `ready` handshake. Defaults to 15s. */
  startupTimeoutMs?: number;
}

interface ImageInput {
  type: "image";
  mimeType: string;
  data: string;
}

interface UsageAcc {
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  costUsd: number | null;
}

interface ReadyInfo {
  protocolVersion: number;
}

interface StartupState {
  promise: Promise<ReadyInfo>;
  resolve: (value: ReadyInfo) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingCommand {
  kind: "command";
  id: string;
  command: string;
  resolve: (data: Record<string, unknown> | undefined) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingPrompt {
  kind: "prompt";
  id: string;
  stage: "awaiting_response" | "admitted" | "awaiting_settlement";
  resolve: (value: { text: string; usage: UsageAcc }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  deltas: string;
  snapshot: string;
  final: string;
  usage: UsageAcc;
  promptResultSeen: boolean;
  waitingSettle: boolean;
  settledSeen: boolean;
}

type Pending = PendingCommand | PendingPrompt;

function extractText(message: unknown): string {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return "";
  const rec = message as Record<string, unknown>;
  if (rec.role !== undefined && rec.role !== "assistant") return "";
  const content = rec.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part !== "object" || part === null || Array.isArray(part)) return "";
      const piece = part as Record<string, unknown>;
      return piece.type === "text" && typeof piece.text === "string" ? piece.text : "";
    })
    .join("");
}

function finiteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** Extract OMP/pi usage shapes without fabricating zero values. */
function accumulateUsage(target: UsageAcc, usage: unknown): void {
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return;
  const rec = usage as Record<string, unknown>;
  const rawDetails = rec.prompt_tokens_details;
  const details =
    typeof rawDetails === "object" && rawDetails !== null && !Array.isArray(rawDetails)
      ? (rawDetails as Record<string, unknown>)
      : undefined;
  const prompt = finiteNumber(rec.promptTokens, rec.inputTokens, rec.prompt_tokens, rec.input);
  if (prompt !== undefined) target.promptTokens = prompt;
  const completion = finiteNumber(
    rec.completionTokens,
    rec.outputTokens,
    rec.completion_tokens,
    rec.output,
  );
  if (completion !== undefined) target.completionTokens = completion;
  const cacheRead = finiteNumber(
    rec.cacheReadTokens,
    rec.cacheRead,
    rec.cache_read_tokens,
    rec.cache_read_input_tokens,
    details?.cached_tokens,
  );
  if (cacheRead !== undefined) target.cacheReadTokens = cacheRead;
  const rawCost = rec.cost;
  const nestedCost =
    typeof rawCost === "object" && rawCost !== null && !Array.isArray(rawCost)
      ? (rawCost as Record<string, unknown>).total
      : undefined;
  const cost = finiteNumber(
    rec.costUsd,
    typeof rawCost === "number" ? rawCost : undefined,
    nestedCost,
    rec.totalCostUsd,
  );
  if (cost !== undefined) target.costUsd = cost;
}

/** Parse a screenshot data URL into the protocol's ImageContent shape. */
function parseScreenshotImages(dataUrl: unknown): ImageInput[] {
  if (dataUrl === null || dataUrl === undefined) return [];
  if (typeof dataUrl !== "string") {
    throw new ProviderError("Unsupported screenshotDataUrl: expected a data:<mime>;base64,<data> string", {
      code: "unsupported_image",
    });
  }
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(dataUrl.trim());
  if (!match) {
    throw new ProviderError("Unsupported screenshotDataUrl: expected data:<mime>;base64,<data>", {
      code: "unsupported_image",
    });
  }
  const mimeType = match[1]!.trim().toLowerCase();
  const data = match[2]!.replace(/\s+/g, "");
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) {
    throw new ProviderError(`Unsupported screenshot mime type: ${mimeType}`, { code: "unsupported_image" });
  }
  if (data.length === 0 || data.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new ProviderError("Unsupported screenshotDataUrl: invalid base64 image data", {
      code: "unsupported_image",
    });
  }
  return [{ type: "image", mimeType, data }];
}

export class OmpDecisionProvider implements ModelProvider {
  readonly name = "omp";
  readonly wantsImage = true;
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private readyInfo: ReadyInfo | null = null;
  private startup: StartupState | null = null;
  private startupNotice: string | null = null;
  private configured = false;
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private activePrompt: PendingPrompt | null = null;
  private readonly retired = new Map<ChildProcessWithoutNullStreams, ReturnType<typeof setTimeout>>();
  private readonly killed = new WeakSet<ChildProcessWithoutNullStreams>();
  private readonly secretValues: string[];
  private disposed = false;

  constructor(private readonly options: OmpDecisionOptions = {}) {
    const secrets = new Set<string>();
    for (const source of [options.env, process.env]) {
      if (!source) continue;
      for (const [key, value] of Object.entries(source)) {
        if (typeof value !== "string" || value.length < 6) continue;
        if (/(?:API_?KEY|_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i.test(key)) secrets.add(value);
      }
    }
    this.secretValues = [...secrets].sort((a, b) => b.length - a.length);
  }

  private redact(text: string): string {
    let out = text;
    for (const secret of this.secretValues) {
      if (secret && out.includes(secret)) out = out.split(secret).join("[REDACTED]");
    }
    return out;
  }

  private log(message: string): void {
    const sanitized = this.redact(message);
    if (sanitized.trim()) this.options.log?.(sanitized);
  }

  private startProcess(): Promise<ReadyInfo> {
    const resolved = resolveOmpCommand("rpc", {
      systemPrompt: buildDecisionSystemPrompt(this.options.language),
      model: this.options.model,
      thinkingLevel: this.options.thinkingLevel,
      maxCostUsd: this.options.maxCostUsd,
    });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(resolved.command, resolved.args, {
        cwd: this.options.cwd,
        shell: resolved.shell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...this.options.env },
        detached: process.platform !== "win32",
      });
    } catch (err) {
      throw new ProviderError(
        this.redact(`Failed to launch OMP RPC process: ${err instanceof Error ? err.message : String(err)}`),
        { code: "omp_unavailable" },
      );
    }
    this.child = child;
    this.buffer = "";
    this.readyInfo = null;
    this.startupNotice = null;
    this.configured = false;

    const deferred = Promise.withResolvers<ReadyInfo>();
    const startupTimeoutMs = this.options.startupTimeoutMs ?? 15_000;
    const timer = setTimeout(() => {
      if (this.startup !== startup) return;
      this.failStartup(
        new ProviderError(`OMP RPC startup timed out after ${startupTimeoutMs} ms`, {
          code: "omp_startup_timeout",
        }),
      );
      this.retireChild();
    }, startupTimeoutMs);
    timer.unref?.();
    const startup: StartupState = { ...deferred, timer };
    this.startup = startup;

    let stderrBuffer = "";
    let stderrTail = "";
    const consumeStderr = (chunk: string): void => {
      stderrTail = (stderrTail + chunk).slice(-4000);
      stderrBuffer += chunk;
      const lines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const text = line.trim();
        if (text) this.log(text);
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.onData(chunk);
    });
    child.stderr.on("data", (chunk: string) => {
      if (this.child !== child) return;
      consumeStderr(chunk);
    });
    child.stdout.on("error", () => {
      /* close/error handlers settle the request */
    });
    child.stderr.on("error", () => {
      /* ignore stderr stream errors */
    });
    child.stdin.on("error", (err) => {
      if (this.child !== child) return;
      const pe = new ProviderError(
        this.redact(`OMP RPC stdin error: ${err.message}`),
        { code: "omp_unavailable" },
      );
      this.handleChildFailure(child, pe);
      this.killOnce(child);
    });
    child.on("error", (err) => {
      this.cleanupRetired(child);
      if (this.child !== child) return;
      const pe = new ProviderError(
        this.redact(`Failed to launch OMP RPC process: ${err.message}`),
        { code: "omp_unavailable" },
      );
      this.handleChildFailure(child, pe);
    });
    child.on("close", (code, signal) => {
      this.cleanupRetired(child);
      if (this.child !== child) return;
      const wasReady = this.readyInfo !== null;
      const remainder = stderrBuffer.trim();
      if (remainder) this.log(remainder);
      stderrBuffer = "";
      const detail = stderrTail.trim() || this.startupNotice || "";
      const exit = `code ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}`;
      const message = wasReady
        ? `OMP RPC process exited with ${exit}`
        : `OMP RPC process exited before ready with ${exit}`;
      const pe = new ProviderError(
        this.redact(detail ? `${message}: ${detail.slice(0, 300)}` : message),
        { code: wasReady ? "omp_exit" : "omp_unavailable" },
      );
      this.handleChildFailure(child, pe);
    });
    return deferred.promise;
  }

  private cleanupRetired(child: ChildProcessWithoutNullStreams): void {
    const timer = this.retired.get(child);
    if (timer) {
      clearTimeout(timer);
      this.retired.delete(child);
    }
  }

  private killOnce(child: ChildProcessWithoutNullStreams): void {
    if (this.killed.has(child)) return;
    this.killed.add(child);
    try {
      killProcessTree(child);
    } catch {
      /* already gone */
    }
  }

  /** Detach a dead/broken child and fail anything waiting on it. */
  private handleChildFailure(child: ChildProcessWithoutNullStreams, err: ProviderError): void {
    if (this.child !== child) return;
    this.child = null;
    this.buffer = "";
    this.readyInfo = null;
    this.startupNotice = null;
    this.configured = false;
    this.failStartup(err);
    this.failAll(err);
  }

  private failStartup(err: Error): void {
    const startup = this.startup;
    if (!startup) return;
    this.startup = null;
    clearTimeout(startup.timer);
    startup.reject(err);
  }

  private rejectPending(pending: Pending, err: Error): void {
    if (this.pending.get(pending.id) !== pending) return;
    this.pending.delete(pending.id);
    clearTimeout(pending.timer);
    if (this.activePrompt === pending) this.activePrompt = null;
    pending.reject(err);
  }

  private failAll(err: Error): void {
    for (const pending of [...this.pending.values()]) this.rejectPending(pending, err);
  }

  private resolvePrompt(pending: PendingPrompt): void {
    if (this.pending.get(pending.id) !== pending) return;
    this.pending.delete(pending.id);
    clearTimeout(pending.timer);
    if (this.activePrompt === pending) this.activePrompt = null;
    pending.resolve({ text: pending.final || pending.snapshot || pending.deltas, usage: pending.usage });
  }

  private ensureReady(): Promise<ReadyInfo> {
    if (this.disposed) {
      return Promise.reject(new ProviderError("OMP provider disposed", { code: "aborted" }));
    }
    if (this.readyInfo) return Promise.resolve(this.readyInfo);
    if (this.startup) return this.startup.promise;
    return this.startProcess();
  }

  private onData(chunk: string): void {
    const lines = (this.buffer + chunk).split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this.onLine(line);
  }

  private frameId(ev: Record<string, unknown>): string | undefined {
    if (typeof ev.id === "string") return ev.id;
    if (typeof ev.id === "number" && Number.isFinite(ev.id)) return String(ev.id);
    return undefined;
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame: unknown;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      // Malformed stdout lines are ignored; the protocol remains usable.
      return;
    }
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return;
    const ev = frame as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type : "";
    switch (type) {
      case "ready":
        this.onReady(ev);
        return;
      case "response":
        this.onResponse(ev);
        return;
      case "prompt_result":
        this.onPromptResult(ev);
        return;
      case "session_settled":
        this.onSessionSettled();
        return;
      case "message_update":
        this.onMessageUpdate(ev);
        return;
      case "message_end":
        this.onMessageEnd(ev);
        return;
      case "agent_end":
        this.onAgentEnd(ev);
        return;
      case "notice":
        if (typeof ev.message === "string") {
          if (!this.readyInfo && ev.level === "error") this.startupNotice = ev.message;
          this.log(`[omp notice${typeof ev.level === "string" ? ` ${ev.level}` : ""}] ${ev.message}`);
        }
        return;
      case "extension_error":
        if (typeof ev.error === "string") this.log(`[omp extension_error] ${ev.error}`);
        return;
      default:
        return;
    }
  }

  private onReady(ev: Record<string, unknown>): void {
    const startup = this.startup;
    if (!startup || this.readyInfo) return; // duplicate or unsolicited ready
    const supported = ev.supportedProtocolVersions;
    if (supported !== undefined) {
      if (!Array.isArray(supported) || !supported.includes(1)) {
        this.failStartup(
          new ProviderError("OMP RPC server does not support protocol version 1", {
            code: "omp_protocol_error",
          }),
        );
        this.retireChild();
        return;
      }
    }
    if (ev.protocolVersion !== undefined) {
      if (typeof ev.protocolVersion !== "number" || ev.protocolVersion !== 1) {
        this.failStartup(
          new ProviderError(
            `Unsupported OMP RPC protocol version: ${String(ev.protocolVersion)} (expected 1)`,
            { code: "omp_protocol_error" },
          ),
        );
        this.retireChild();
        return;
      }
    }
    const info: ReadyInfo = {
      protocolVersion: typeof ev.protocolVersion === "number" ? ev.protocolVersion : 1,
    };
    this.readyInfo = info;
    this.startup = null;
    clearTimeout(startup.timer);
    startup.resolve(info);
  }

  private mapErrorCode(rawCode: string | undefined, httpStatus: number | null): string {
    if (rawCode === "cost_cap") {
      const capped =
        typeof this.options.maxCostUsd === "number" && Number.isFinite(this.options.maxCostUsd);
      return capped ? "budget_exhausted" : "cost_limit";
    }
    if (rawCode) return rawCode;
    if (httpStatus === 429) return "rate_limited";
    if (httpStatus !== null && httpStatus >= 500) return "server_error";
    return "provider_error";
  }

  private responseError(ev: Record<string, unknown>, fallback: string): ProviderError {
    const message =
      typeof ev.error === "string" && ev.error
        ? ev.error
        : typeof ev.message === "string" && ev.message
          ? ev.message
          : fallback;
    const code = this.mapErrorCode(typeof ev.code === "string" ? ev.code : undefined, null);
    return new ProviderError(this.redact(message), { code });
  }

  private promptResultError(raw: unknown): ProviderError {
    if (typeof raw === "string") {
      return new ProviderError(this.redact(raw), { code: "provider_error" });
    }
    const rec =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const message = typeof rec.message === "string" && rec.message ? rec.message : "OMP prompt failed";
    const status = finiteNumber(rec.httpStatus) ?? null;
    const code = this.mapErrorCode(typeof rec.code === "string" ? rec.code : undefined, status);
    const err = new ProviderError(this.redact(message), { code, status });
    if (typeof rec.retryable === "boolean") {
      (err as ProviderError & { retryable?: boolean }).retryable = rec.retryable;
    }
    return err;
  }

  private onResponse(ev: Record<string, unknown>): void {
    const id = this.frameId(ev);
    if (id === undefined) {
      if (ev.command === "parse" && typeof ev.error === "string") {
        this.log(`[omp parse] ${ev.error}`);
      }
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.kind === "command") {
      if (typeof ev.success !== "boolean" || ev.command !== pending.command) {
        this.rejectPending(
          pending,
          new ProviderError(
            `Malformed OMP RPC response for ${pending.command}`,
            { code: "omp_protocol_error" },
          ),
        );
        return;
      }
      if (!ev.success) {
        this.rejectPending(pending, this.responseError(ev, `OMP RPC ${pending.command} failed`));
        return;
      }
      const data =
        typeof ev.data === "object" && ev.data !== null && !Array.isArray(ev.data)
          ? (ev.data as Record<string, unknown>)
          : undefined;
      if (this.pending.get(pending.id) !== pending) return;
      this.pending.delete(pending.id);
      clearTimeout(pending.timer);
      pending.resolve(data);
      return;
    }
    if (typeof ev.success !== "boolean" || ev.command !== "prompt") {
      this.rejectPending(
        pending,
        new ProviderError("Malformed OMP RPC prompt response", { code: "omp_protocol_error" }),
      );
      return;
    }
    if (!ev.success) {
      this.rejectPending(pending, this.responseError(ev, "OMP prompt command failed"));
      return;
    }
    if (pending.stage !== "awaiting_response") return; // duplicate admission response
    const data =
      typeof ev.data === "object" && ev.data !== null && !Array.isArray(ev.data)
        ? (ev.data as Record<string, unknown>)
        : undefined;
    if (data && data.agentInvoked === false) {
      this.rejectPending(
        pending,
        new ProviderError("OMP prompt finished locally without invoking the agent", {
          code: "provider_error",
        }),
      );
      return;
    }
    pending.stage = "admitted";
  }

  private onPromptResult(ev: Record<string, unknown>): void {
    const id = this.frameId(ev);
    if (id === undefined) return;
    const pending = this.pending.get(id);
    if (!pending || pending.kind !== "prompt") return;
    if (pending.stage === "awaiting_response") {
      this.rejectPending(
        pending,
        new ProviderError("OMP prompt_result arrived before prompt admission", {
          code: "omp_protocol_error",
        }),
      );
      return;
    }
    if (pending.promptResultSeen) return; // duplicate or late result
    const status = ev.status;
    if (status !== "completed" && status !== "aborted" && status !== "error") {
      this.rejectPending(
        pending,
        new ProviderError(`OMP prompt_result had invalid status: ${String(status)}`, {
          code: "omp_protocol_error",
        }),
      );
      return;
    }
    pending.promptResultSeen = true;
    if (status === "aborted") {
      this.rejectPending(pending, new ProviderError("OMP prompt was aborted", { code: "aborted" }));
      return;
    }
    if (status === "error") {
      this.rejectPending(pending, this.promptResultError(ev.error));
      return;
    }
    if (ev.sessionSettled === false && !pending.settledSeen) {
      pending.waitingSettle = true;
      pending.stage = "awaiting_settlement";
      return;
    }
    this.resolvePrompt(pending);
  }

  private onSessionSettled(): void {
    const pending = this.activePrompt;
    if (!pending) return;
    pending.settledSeen = true;
    if (pending.waitingSettle) this.resolvePrompt(pending);
  }

  private onMessageUpdate(ev: Record<string, unknown>): void {
    const pending = this.activePrompt;
    if (!pending) return;
    const message = ev.message;
    if (
      typeof message === "object" &&
      message !== null &&
      !Array.isArray(message) &&
      (message as Record<string, unknown>).role !== undefined &&
      (message as Record<string, unknown>).role !== "assistant"
    ) {
      return;
    }
    const ame =
      typeof ev.assistantMessageEvent === "object" &&
      ev.assistantMessageEvent !== null &&
      !Array.isArray(ev.assistantMessageEvent)
        ? (ev.assistantMessageEvent as Record<string, unknown>)
        : undefined;
    const update = ame ?? ev;
    const type = typeof update.type === "string" ? update.type : "";
    if (type === "text_delta" || type === "text") {
      const delta = update.delta ?? update.text;
      if (typeof delta === "string") pending.deltas += delta;
    }
    const snapshot = extractText(message);
    if (snapshot) pending.snapshot = snapshot;
  }

  private onMessageEnd(ev: Record<string, unknown>): void {
    const pending = this.activePrompt;
    if (!pending) return;
    const message = ev.message;
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      accumulateUsage(pending.usage, ev.usage);
      return;
    }
    const rec = message as Record<string, unknown>;
    if (typeof rec.role === "string" && rec.role !== "assistant") return;
    const text = extractText(message);
    if (text) pending.final = text;
    accumulateUsage(pending.usage, ev.usage);
    accumulateUsage(pending.usage, rec.usage);
  }

  private onAgentEnd(ev: Record<string, unknown>): void {
    const pending = this.activePrompt;
    if (!pending) return;
    if (!Array.isArray(ev.messages)) return;
    for (let i = ev.messages.length - 1; i >= 0; i -= 1) {
      const message = ev.messages[i];
      const text = extractText(message);
      if (text) {
        if (!pending.final && !pending.snapshot) pending.final = text;
        if (typeof message === "object" && message !== null && !Array.isArray(message)) {
          accumulateUsage(pending.usage, (message as Record<string, unknown>).usage);
        }
        break;
      }
    }
  }

  private sendCommand(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined> {
    const child = this.child;
    if (!child || child.exitCode !== null || !child.stdin.writable) {
      return Promise.reject(
        new ProviderError("OMP RPC process is not available", { code: "omp_unavailable" }),
      );
    }
    const id = String(this.nextId++);
    const deferred = Promise.withResolvers<Record<string, unknown> | undefined>();
    const timer = setTimeout(() => {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.rejectPending(
        pending,
        new ProviderError(`OMP RPC ${type} timed out after ${timeoutMs} ms`, { code: "timeout" }),
      );
      this.retireChild();
    }, timeoutMs);
    timer.unref?.();
    const pending: PendingCommand = {
      kind: "command",
      id,
      command: type,
      resolve: deferred.resolve,
      reject: deferred.reject,
      timer,
    };
    this.pending.set(id, pending);
    try {
      child.stdin.write(JSON.stringify({ id, type, ...payload }) + "\n");
    } catch (err) {
      this.rejectPending(
        pending,
        new ProviderError(
          this.redact(`Failed to write to OMP RPC: ${err instanceof Error ? err.message : String(err)}`),
          { code: "omp_unavailable" },
        ),
      );
      this.retireChild();
    }
    return deferred.promise;
  }

  private async configureSession(): Promise<void> {
    const timeoutMs = Math.max(100, Math.min(this.options.timeoutMs ?? 60_000, 10_000));
    await this.sendCommand("set_auto_retry", { enabled: false }, timeoutMs);
    await this.sendCommand("set_cache_warming", { mode: "off" }, timeoutMs);
  }

  private retireChild(options: { sendAbort?: boolean } = {}): void {
    const child = this.child;
    this.child = null;
    this.buffer = "";
    this.readyInfo = null;
    this.startupNotice = null;
    this.configured = false;
    if (this.startup) {
      this.failStartup(
        new ProviderError("OMP RPC process stopped", { code: "omp_unavailable" }),
      );
    }
    if (!child) return;
    if (options.sendAbort) {
      try {
        if (child.exitCode === null && child.stdin.writable) {
          child.stdin.write(JSON.stringify({ id: String(this.nextId++), type: "abort" }) + "\n");
        }
      } catch {
        /* best effort */
      }
      // Give the child a brief moment to read the abort frame before killing it.
      const timer = setTimeout(() => {
        this.retired.delete(child);
        this.killOnce(child);
      }, 100);
      timer.unref?.();
      this.retired.set(child, timer);
    } else {
      this.killOnce(child);
    }
  }

  async decide(input: BoundedObservationContext, signal?: AbortSignal): Promise<ModelDecision> {
    if (this.disposed) {
      throw new ProviderError("OMP provider disposed", { code: "aborted" });
    }
    if (signal?.aborted) {
      throw new ProviderError("aborted", { code: "aborted" });
    }
    const images = parseScreenshotImages(input.screenshotDataUrl);
    const gate = input.modelBudget?.consumeAttempt();
    if (gate && !gate.ok) {
      throw new ProviderError(`Model budget exhausted: ${gate.detail}`, {
        code: gate.reason === "time_limit" ? "time_limit" : "budget_exhausted",
      });
    }
    const timeoutMs = this.options.timeoutMs ?? 60_000;
    let abortListener: (() => void) | undefined;
    const abort = signal ? Promise.withResolvers<never>() : null;
    if (signal && abort) {
      abortListener = () => abort.reject(new ProviderError("aborted", { code: "aborted" }));
      signal.addEventListener("abort", abortListener, { once: true });
    }
    const abortPromise = abort?.promise ?? null;
    const race = <T>(promise: Promise<T>): Promise<T> =>
      abortPromise ? Promise.race([promise, abortPromise]) : promise;
    let promptSent = false;
    try {
      await race(this.ensureReady());
      if (!this.configured) {
        await race(this.configureSession());
        this.configured = true;
      }
      const child = this.child;
      if (!child || child.exitCode !== null || !child.stdin.writable) {
        throw new ProviderError("OMP RPC process is not available", { code: "omp_unavailable" });
      }
      const id = String(this.nextId++);
      const frame: Record<string, unknown> = {
        id,
        type: "prompt",
        message: buildDecisionUserText(input),
      };
      if (images.length > 0) frame.images = images;
      const promptInputBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
      const deferred = Promise.withResolvers<{ text: string; usage: UsageAcc }>();
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending || pending.kind !== "prompt") return;
        this.rejectPending(
          pending,
          new ProviderError(`OMP decision timed out after ${timeoutMs} ms`, { code: "timeout" }),
        );
        this.retireChild({ sendAbort: true });
      }, timeoutMs);
      timer.unref?.();
      const pending: PendingPrompt = {
        kind: "prompt",
        id,
        stage: "awaiting_response",
        resolve: deferred.resolve,
        reject: deferred.reject,
        timer,
        deltas: "",
        snapshot: "",
        final: "",
        usage: { costUsd: null },
        promptResultSeen: false,
        waitingSettle: false,
        settledSeen: false,
      };
      this.pending.set(id, pending);
      this.activePrompt = pending;
      promptSent = true;
      try {
        child.stdin.write(JSON.stringify(frame) + "\n");
      } catch (err) {
        this.rejectPending(
          pending,
          new ProviderError(
            this.redact(`Failed to write to OMP RPC: ${err instanceof Error ? err.message : String(err)}`),
            { code: "omp_unavailable" },
          ),
        );
        this.retireChild();
      }
      const result = await race(deferred.promise);
      const decision = parseModelOutput(result.text, input.allowReload);
      const usage: NonNullable<ModelDecision["usage"]> = { modelCalls: 1, costUsd: result.usage.costUsd, inputBytes: promptInputBytes };
      if (result.usage.promptTokens !== undefined) usage.promptTokens = result.usage.promptTokens;
      if (result.usage.completionTokens !== undefined) usage.completionTokens = result.usage.completionTokens;
      if (result.usage.cacheReadTokens !== undefined) usage.cacheReadTokens = result.usage.cacheReadTokens;
      return { ...decision, usage };
    } catch (err) {
      if (this.disposed) {
        throw new ProviderError("OMP provider disposed", { code: "aborted" });
      }
      if (signal?.aborted) {
        this.failAll(new ProviderError("aborted", { code: "aborted" }));
        this.retireChild({ sendAbort: promptSent });
        throw new ProviderError("aborted", { code: "aborted" });
      }
      throw err;
    } finally {
      if (signal && abortListener) signal.removeEventListener("abort", abortListener);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const aborted = new ProviderError("OMP provider disposed", { code: "aborted" });
    this.failStartup(aborted);
    this.failAll(aborted);
    for (const [child, timer] of [...this.retired.entries()]) {
      clearTimeout(timer);
      this.retired.delete(child);
      this.killOnce(child);
    }
    const child = this.child;
    this.child = null;
    this.buffer = "";
    this.readyInfo = null;
    this.configured = false;
    if (child) this.killOnce(child);
  }
}
