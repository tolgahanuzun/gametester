import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";
import type { TimelineEvent } from "../contracts/timeline.js";

export interface TimelineTailOptions {
  /** Maximum bytes read from the raw file in a single poll (default 256 KiB). */
  maxBytesPerPoll?: number;
  /** Maximum number of events emitted in a single poll (default 1000). */
  maxEventsPerPoll?: number;
  /** Guard for a line that never terminates with a newline (default 1 MiB chars). */
  maxPendingChars?: number;
  /** Skip events with seq <= this value (for reconnect catch-up). Default -1. */
  initialLastSeq?: number;
}

export interface TimelineTailStats {
  bytesRead: number;
  linesParsed: number;
  eventsEmitted: number;
  polls: number;
  resets: number;
}

export interface TimelinePollResult {
  events: TimelineEvent[];
  /** True when the raw file was truncated, replaced or removed and state was reset. */
  reset: boolean;
  /** True once the gzipped final timeline has been fully consumed. */
  done: boolean;
  /** Complete non-empty lines that were skipped as malformed or oversized. */
  malformedLines: number;
}

const DEFAULT_MAX_BYTES_PER_POLL = 256 * 1024;
const DEFAULT_MAX_EVENTS_PER_POLL = 1000;
const DEFAULT_MAX_PENDING_CHARS = 1024 * 1024;

function emptyResult(done = false): TimelinePollResult {
  return { events: [], reset: false, done, malformedLines: 0 };
}

/**
 * Incremental tail reader for a live append-only JSONL timeline.
 *
 * Reads only newly appended bytes per poll (bounded per poll), keeps a byte
 * offset plus a UTF-8 StringDecoder for split multibyte sequences, emits only
 * complete newline-terminated lines and de-duplicates by monotonically
 * increasing `seq`. Detects truncation/replacement, missing files and the
 * finalization switch from `timeline.jsonl` to `timeline.jsonl.gz`.
 */
export class TimelineTail {
  private readonly gzPath: string;
  private readonly maxBytesPerPoll: number;
  private readonly maxEventsPerPoll: number;
  private readonly maxPendingChars: number;

  private fd: FileHandle | null = null;
  private identity: string | null = null;
  private offset = 0;
  private decoder = new StringDecoder("utf8");
  private pending = "";
  private oversize = false;
  private lastSeqValue = -1;
  private doneFlag = false;
  private closed = false;
  private readonly statsValue: TimelineTailStats = {
    bytesRead: 0,
    linesParsed: 0,
    eventsEmitted: 0,
    polls: 0,
    resets: 0,
  };

  private gzStarted = false;
  private gzStream: zlib.Gunzip | null = null;
  private gzSource: fs.ReadStream | null = null;
  private gzChunks: AsyncGenerator<Buffer> | null = null;
  private gzStreamEnded = false;
  private gzDecoderFlushed = false;
  private gzFinalized = false;

  constructor(
    readonly rawPath: string,
    options: TimelineTailOptions = {},
  ) {
    this.gzPath = `${rawPath}.gz`;
    this.maxBytesPerPoll = Math.max(1, Math.floor(options.maxBytesPerPoll ?? DEFAULT_MAX_BYTES_PER_POLL));
    this.maxEventsPerPoll = Math.max(1, Math.floor(options.maxEventsPerPoll ?? DEFAULT_MAX_EVENTS_PER_POLL));
    this.maxPendingChars = Math.max(16, Math.floor(options.maxPendingChars ?? DEFAULT_MAX_PENDING_CHARS));
    this.lastSeqValue = Number.isInteger(options.initialLastSeq)
      ? Math.max(-1, options.initialLastSeq ?? -1)
      : -1;
  }

  get lastSeq(): number {
    return this.lastSeqValue;
  }

  get isDone(): boolean {
    return this.doneFlag;
  }

  get stats(): TimelineTailStats {
    return { ...this.statsValue };
  }

  async poll(): Promise<TimelinePollResult> {
    if (this.closed) return emptyResult(true);
    this.statsValue.polls++;
    const result = emptyResult();
    if (this.doneFlag) {
      result.done = true;
      return result;
    }

    // Finalization already in progress: ignore a stale/recreated raw path.
    if (this.gzStarted && !this.gzFinalized) {
      await this.pollFinalized(result);
      return result;
    }

    let st: fs.Stats | null = null;
    try {
      const s = await fs.promises.stat(this.rawPath);
      if (s.isFile()) st = s;
    } catch {
      st = null;
    }

    if (!st) {
      let gzExists = false;
      try {
        const gs = await fs.promises.stat(this.gzPath);
        gzExists = gs.isFile();
      } catch {
        gzExists = false;
      }
      if (gzExists) {
        await this.closeRawHandle();
        this.discardRawBuffer();
        await this.pollFinalized(result);
        return result;
      }
      if (this.offset > 0 || this.pending.length > 0 || this.fd !== null) {
        await this.resetState();
        result.reset = true;
      }
      return result;
    }

    const identity = `${st.dev}:${st.ino}`;
    const replaced =
      this.fd !== null && this.identity !== null && st.ino !== 0 && identity !== this.identity;
    if (replaced || st.size < this.offset) {
      await this.resetState();
      result.reset = true;
    }

    if (this.fd === null) {
      try {
        this.fd = await fs.promises.open(this.rawPath, "r");
        this.identity = identity;
      } catch {
        return result;
      }
    }

    // Drain complete lines left over from a previous poll's event/byte cap.
    this.appendText("", result);

    let bytesThisPoll = 0;
    while (result.events.length < this.maxEventsPerPoll && bytesThisPoll < this.maxBytesPerPoll) {
      if (this.offset >= st.size) break;
      const budget = Math.min(this.maxBytesPerPoll - bytesThisPoll, st.size - this.offset);
      const chunk = Buffer.allocUnsafe(budget);
      let bytesRead: number;
      try {
        ({ bytesRead } = await this.fd.read(chunk, 0, budget, this.offset));
      } catch {
        break;
      }
      if (bytesRead <= 0) break;
      this.offset += bytesRead;
      bytesThisPoll += bytesRead;
      this.statsValue.bytesRead += bytesRead;
      const text = this.decoder.write(chunk.subarray(0, bytesRead));
      this.appendText(text, result);
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.closeRawHandle();
    await this.closeGzStream();
    this.pending = "";
  }

  private async resetState(): Promise<void> {
    await this.closeRawHandle();
    await this.closeGzStream();
    this.discardRawBuffer();
    this.identity = null;
    this.lastSeqValue = -1;
    this.doneFlag = false;
    this.gzStarted = false;
    this.gzFinalized = false;
    this.statsValue.resets++;
  }

  private discardRawBuffer(): void {
    this.offset = 0;
    this.decoder = new StringDecoder("utf8");
    this.pending = "";
    this.oversize = false;
  }

  private async closeRawHandle(): Promise<void> {
    const fd = this.fd;
    this.fd = null;
    if (fd) {
      try {
        await fd.close();
      } catch {
        /* already closed */
      }
    }
  }

  private async closeGzStream(): Promise<void> {
    const chunks = this.gzChunks;
    this.gzChunks = null;
    const gunzip = this.gzStream;
    this.gzStream = null;
    const source = this.gzSource;
    this.gzSource = null;
    try {
      source?.destroy();
    } catch {
      /* ignore */
    }
    try {
      gunzip?.destroy();
    } catch {
      /* ignore */
    }
    if (chunks) {
      try {
        await chunks.return?.(undefined);
      } catch {
        /* ignore */
      }
    }
  }

  private appendText(text: string, result: TimelinePollResult): void {
    if (text.length > 0) this.pending += text;
    if (this.pending.length === 0) return;

    if (this.oversize) {
      const nl = this.pending.indexOf("\n");
      if (nl < 0) {
        this.pending = "";
        return;
      }
      this.pending = this.pending.slice(nl + 1);
      this.oversize = false;
    }

    let start = 0;
    while (result.events.length < this.maxEventsPerPoll) {
      const nl = this.pending.indexOf("\n", start);
      if (nl < 0) break;
      const line = this.pending.slice(start, nl);
      start = nl + 1;
      this.consumeLine(line, result);
    }
    if (start > 0) this.pending = this.pending.slice(start);

    // A line with no newline beyond the cap is treated as corrupt and dropped
    // up to the next newline, keeping memory bounded.
    if (this.pending.indexOf("\n") < 0 && this.pending.length > this.maxPendingChars) {
      this.pending = "";
      this.oversize = true;
      result.malformedLines++;
    }
  }

  private consumeLine(line: string, result: TimelinePollResult): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    this.statsValue.linesParsed++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      result.malformedLines++;
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      result.malformedLines++;
      return;
    }
    if (!("seq" in parsed)) {
      result.malformedLines++;
      return;
    }
    const seq = parsed.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      result.malformedLines++;
      return;
    }
    if (seq <= this.lastSeqValue) return; // duplicate or late
    this.lastSeqValue = seq;
    result.events.push(parsed as TimelineEvent);
    this.statsValue.eventsEmitted++;
  }

  private async pollFinalized(result: TimelinePollResult): Promise<void> {
    if (this.gzFinalized) {
      this.doneFlag = true;
      result.done = true;
      return;
    }
    if (!this.gzStarted) {
      try {
        const source = fs.createReadStream(this.gzPath);
        const gunzip = zlib.createGunzip();
        source.on("error", (err) => gunzip.destroy(err));
        source.pipe(gunzip);
        this.gzSource = source;
        this.gzStream = gunzip;
        this.gzChunks = gunzip[Symbol.asyncIterator]() as AsyncGenerator<Buffer>;
        this.gzStarted = true;
      } catch {
        this.gzFinalized = true;
        this.doneFlag = true;
        result.done = true;
        return;
      }
    }

    // Drain complete lines buffered from an earlier bounded poll.
    this.appendText("", result);

    let bytesThisPoll = 0;
    while (
      result.events.length < this.maxEventsPerPoll &&
      bytesThisPoll < this.maxBytesPerPoll &&
      !this.gzStreamEnded &&
      this.gzChunks !== null
    ) {
      let next: IteratorResult<Buffer>;
      try {
        next = await this.gzChunks.next();
      } catch {
        result.malformedLines++;
        this.gzStreamEnded = true;
        break;
      }
      if (next.done) {
        this.gzStreamEnded = true;
        break;
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      bytesThisPoll += chunk.byteLength;
      this.statsValue.bytesRead += chunk.byteLength;
      const text = this.decoder.write(chunk);
      this.appendText(text, result);
    }

    if (this.gzStreamEnded && !this.gzDecoderFlushed) {
      this.gzDecoderFlushed = true;
      const tail = this.decoder.end();
      if (tail.length > 0) this.appendText(tail, result);
    }

    if (this.gzStreamEnded && this.gzDecoderFlushed) {
      const hasCompleteLine = this.pending.indexOf("\n") >= 0;
      if (!hasCompleteLine) {
        if (this.pending.trim().length > 0) {
          result.malformedLines++;
        }
        this.pending = "";
        this.gzFinalized = true;
        this.doneFlag = true;
        result.done = true;
        await this.closeGzStream();
      }
    }
  }
}
