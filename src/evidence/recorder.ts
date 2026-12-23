import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type { TimelineEvent, TimelineEventInput } from "../contracts/timeline.js";

async function renameOverwrite(tmp: string, dest: string): Promise<void> {
  try {
    await fs.promises.rename(tmp, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EEXIST" || code === "EACCES")) {
      await fs.promises.rm(dest, { force: true });
      await fs.promises.rename(tmp, dest);
      return;
    }
    throw err;
  }
}

export interface FinalizedTimeline {
  relPath: string;
  absPath: string;
  bytes: number;
  sha256: string;
  eventCount: number;
}

/**
 * Append-only JSONL timeline. Monotonic tMs and seq; gzipped on finalize.
 */
export class TimelineRecorder {
  private fd: number | null = null;
  private seq = 0;
  private readonly startMono = performance.now();
  private tMsOffset = 0;
  private lastTMs = 0;
  private bytesWritten = 0;
  private readonly maxBytes: number;
  truncated = false;
  droppedEvents = 0;
  readonly filePath: string;

  constructor(
    private readonly runId: string,
    private readonly runDir: string,
    options: { maxBytes?: number } = {},
  ) {
    fs.mkdirSync(runDir, { recursive: true });
    this.filePath = path.join(runDir, "timeline.jsonl");
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    this.fd = fs.openSync(this.filePath, "a");
  }

  /**
   * Seed the timeline with events carried over from a previous run on resume.
   * Preserves original event metadata (including source runId and timestamps)
   * while re-indexing seq and advancing tMsOffset so new events continue seamlessly.
   */
  seedEvents(events: TimelineEvent[]): number {
    if (this.fd === null) throw new Error("Timeline recorder already finalized");
    let seeded = 0;
    for (const prev of events) {
      const event = { ...prev, seq: this.seq } as TimelineEvent;
      const line = `${JSON.stringify(event)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (this.bytesWritten + lineBytes > this.maxBytes) {
        this.truncated = true;
        this.droppedEvents++;
        continue;
      }
      fs.writeSync(this.fd, line);
      this.bytesWritten += lineBytes;
      this.seq++;
      seeded++;
      if (typeof prev.tMs === "number" && Number.isFinite(prev.tMs) && prev.tMs > this.lastTMs) {
        this.lastTMs = prev.tMs;
      }
    }
    this.tMsOffset = this.lastTMs;
    return seeded;
  }

  append(input: TimelineEventInput): TimelineEvent {
    if (this.fd === null) throw new Error("Timeline recorder already finalized");
    const tMs = Math.max(this.lastTMs, this.tMsOffset + Math.max(0, Math.round(performance.now() - this.startMono)));
    this.lastTMs = tMs;
    const event = {
      schemaVersion: 1,
      runId: this.runId,
      seq: this.seq,
      tMs,
      utc: new Date().toISOString(),
      ...input,
    } as TimelineEvent;
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (this.bytesWritten + lineBytes > this.maxBytes) {
      this.truncated = true;
      this.droppedEvents++;
      return event;
    }
    fs.writeSync(this.fd, line);
    this.bytesWritten += lineBytes;
    this.seq++;
    return event;
  }

  get eventCount(): number {
    return this.seq;
  }

  get lastSeq(): number {
    return this.seq - 1;
  }

  async finalize(): Promise<FinalizedTimeline> {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
    const gzAbs = path.join(this.runDir, "timeline.jsonl.gz");
    const tmpAbs = `${gzAbs}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    let bytes = 0;
    const hash = crypto.createHash("sha256");
    const source = fs.existsSync(this.filePath)
      ? fs.createReadStream(this.filePath)
      : Readable.from([]);
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.byteLength;
        hash.update(buf);
        callback(null, buf);
      },
    });
    try {
      await pipeline(source, zlib.createGzip(), counter, fs.createWriteStream(tmpAbs));
      await renameOverwrite(tmpAbs, gzAbs);
    } catch (err) {
      await fs.promises.rm(tmpAbs, { force: true }).catch(() => {});
      throw err;
    }
    if (fs.existsSync(this.filePath)) await fs.promises.unlink(this.filePath);
    return {
      relPath: "timeline.jsonl.gz",
      absPath: gzAbs,
      bytes,
      sha256: hash.digest("hex"),
      eventCount: this.seq,
    };
  }

  close(): void {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}

export function readTimelineEvents(filePath: string): TimelineEvent[] {
  const raw = filePath.endsWith(".gz")
    ? zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf-8")
    : fs.readFileSync(filePath, "utf-8");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as TimelineEvent);
}

/**
 * Lenient reader for live UI polling: tolerates a partially written trailing
 * line or a file that disappears during finalization (raw -> gz).
 */
export function readTimelineEventsLenient(filePath: string): TimelineEvent[] {
  let raw: string;
  try {
    raw = filePath.endsWith(".gz")
      ? zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf-8")
      : fs.readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }
  const out: TimelineEvent[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      out.push(JSON.parse(line) as TimelineEvent);
    } catch {
      /* partial line while the worker is writing */
    }
  }
  return out;
}
