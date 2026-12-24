import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { TimelineEvent } from "../../src/contracts/timeline.js";
import { readTimelineEventsLenient } from "../../src/evidence/recorder.js";
import { TimelineTail, type TimelinePollResult } from "../../src/evidence/timeline-tail.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

function makeDir(): string {
  const dir = tempDir("gqa-tail-");
  dirs.push(dir);
  return dir;
}

function makeEvent(seq: number, text = `event-${seq}`): TimelineEvent {
  return {
    schemaVersion: 1,
    runId: "run_tail",
    seq,
    tMs: seq * 10,
    utc: new Date(Date.UTC(2026, 0, 1) + seq * 10).toISOString(),
    type: "console.event",
    level: "info",
    text,
  };
}

function toLines(events: readonly TimelineEvent[]): string {
  return events.map((e) => `${JSON.stringify(e)}\n`).join("");
}

async function drainUntil(
  tail: TimelineTail,
  expected: number,
  maxPolls = 200,
): Promise<{ events: TimelineEvent[]; reset: boolean; done: boolean; polls: number }> {
  const events: TimelineEvent[] = [];
  let reset = false;
  let done = false;
  let polls = 0;
  while (polls < maxPolls) {
    const r = await tail.poll();
    polls++;
    events.push(...r.events);
    reset = reset || r.reset;
    done = done || r.done;
    if (events.length >= expected) break;
    if (r.events.length === 0 && !r.reset && !r.done) break;
  }
  return { events, reset, done, polls };
}

describe("TimelineTail", () => {
  it("waits for a missing file, then reads each appended byte exactly once across polls", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const tail = new TimelineTail(rawPath);

    const before = await tail.poll();
    expect(before).toEqual({ events: [], reset: false, done: false, malformedLines: 0 });
    expect(tail.stats.polls).toBe(1);
    expect(tail.stats.bytesRead).toBe(0);

    const seen: number[] = [];
    let expectedBytes = 0;
    for (let batch = 0; batch < 4; batch++) {
      const events = [0, 1, 2].map((i) => makeEvent(batch * 3 + i));
      const chunk = toLines(events);
      fs.appendFileSync(rawPath, chunk);
      expectedBytes += Buffer.byteLength(chunk, "utf8");
      const beforeRead = tail.stats.bytesRead;
      const r = await tail.poll();
      expect(r.events.map((e) => e.seq)).toEqual([batch * 3, batch * 3 + 1, batch * 3 + 2]);
      expect(tail.stats.bytesRead - beforeRead).toBe(Buffer.byteLength(chunk, "utf8"));
      seen.push(...r.events.map((e) => e.seq));
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(tail.stats.bytesRead).toBe(expectedBytes);
    expect(tail.stats.eventsEmitted).toBe(12);
    expect(tail.stats.linesParsed).toBe(12);
    expect(tail.lastSeq).toBe(11);

    // Polling with no new bytes reads nothing and emits nothing.
    const beforeIdle = tail.stats.bytesRead;
    const idle = await tail.poll();
    expect(idle.events).toEqual([]);
    expect(tail.stats.bytesRead).toBe(beforeIdle);
    await tail.close();
  });

  it("handles split UTF-8 multibyte sequences and partial JSONL lines", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const event = makeEvent(0, "héllo 世界 🚀 çğıöşü");
    const line = toLines([event]);
    const bytes = Buffer.from(line, "utf8");
    const tail = new TimelineTail(rawPath);

    // Write in 5-byte pieces; boundaries split multibyte code points and JSON.
    const pieceSize = 5;
    let emitted = 0;
    for (let off = 0; off < bytes.byteLength; off += pieceSize) {
      const piece = bytes.subarray(off, Math.min(off + pieceSize, bytes.byteLength));
      fs.appendFileSync(rawPath, piece);
      const r = await tail.poll();
      emitted += r.events.length;
      if (off + pieceSize < bytes.byteLength) {
        expect(r.events).toEqual([]);
        expect(r.malformedLines).toBe(0);
      }
    }
    const last = await tail.poll();
    emitted += last.events.length;
    expect(emitted).toBe(1);
    expect(tail.lastSeq).toBe(0);
    expect(tail.stats.bytesRead).toBe(bytes.byteLength);
    expect(tail.stats.linesParsed).toBe(1);
    expect(last.malformedLines).toBe(0);
    await tail.close();
  });

  it("bounds bytes and events per poll, carrying leftovers to the next poll", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const events = Array.from({ length: 7 }, (_, i) => makeEvent(i, `payload-${i}-${"x".repeat(40)}`));
    fs.writeFileSync(rawPath, toLines(events));
    const size = fs.statSync(rawPath).size;

    const perByte = new TimelineTail(rawPath, { maxBytesPerPoll: 64 });
    const collected: number[] = [];
    let prevBytes = 0;
    for (let i = 0; i < 100 && collected.length < events.length; i++) {
      const r = await perByte.poll();
      const delta = perByte.stats.bytesRead - prevBytes;
      prevBytes = perByte.stats.bytesRead;
      expect(delta).toBeLessThanOrEqual(64);
      collected.push(...r.events.map((e) => e.seq));
    }
    expect(collected).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(perByte.stats.bytesRead).toBe(size);
    await perByte.close();

    const perEvent = new TimelineTail(rawPath, { maxEventsPerPoll: 2 });
    const polls: number[][] = [];
    for (let i = 0; i < 10; i++) {
      const r = await perEvent.poll();
      if (r.events.length === 0) break;
      expect(r.events.length).toBeLessThanOrEqual(2);
      polls.push(r.events.map((e) => e.seq));
    }
    expect(polls).toEqual([[0, 1], [2, 3], [4, 5], [6]]);
    expect(perEvent.stats.bytesRead).toBe(size);
    await perEvent.close();
  });

  it("skips malformed complete lines without advancing lastSeq", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const tail = new TimelineTail(rawPath);

    fs.appendFileSync(rawPath, toLines([makeEvent(0)]));
    expect((await tail.poll()).events.map((e) => e.seq)).toEqual([0]);

    fs.appendFileSync(rawPath, "{not json\n");
    fs.appendFileSync(rawPath, "{\"type\":\"console.event\"}\n");
    fs.appendFileSync(rawPath, "[]\n");
    fs.appendFileSync(rawPath, "   \n");
    let r = await tail.poll();
    expect(r.events).toEqual([]);
    expect(tail.lastSeq).toBe(0);
    expect(r.malformedLines).toBe(3);

    fs.appendFileSync(rawPath, toLines([makeEvent(1), makeEvent(2)]));
    r = await tail.poll();
    expect(r.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(tail.lastSeq).toBe(2);
    expect(tail.stats.eventsEmitted).toBe(3);
    expect(r.malformedLines).toBe(0);
    await tail.close();
  });

  it("drops duplicate and late seq values while preserving order", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const tail = new TimelineTail(rawPath);
    const ev = (seq: number) => makeEvent(seq);

    fs.writeFileSync(rawPath, toLines([ev(0), ev(1), ev(2)]));
    let r = await tail.poll();
    expect(r.events.map((e) => e.seq)).toEqual([0, 1, 2]);

    fs.appendFileSync(rawPath, toLines([ev(2), ev(1), ev(0), ev(3), ev(3), ev(4)]));
    r = await tail.poll();
    expect(r.events.map((e) => e.seq)).toEqual([3, 4]);
    expect(tail.lastSeq).toBe(4);

    fs.appendFileSync(rawPath, toLines([ev(5)]));
    r = await tail.poll();
    expect(r.events.map((e) => e.seq)).toEqual([5]);
    expect(tail.stats.eventsEmitted).toBe(6);
    await tail.close();
  });

  it("resets on truncation, replacement and a missing file", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const tail = new TimelineTail(rawPath);

    fs.writeFileSync(rawPath, toLines(Array.from({ length: 5 }, (_, i) => makeEvent(i))));
    expect((await tail.poll()).events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    const prevOffset = tail.stats.bytesRead;

    // Truncate and rewrite with fewer bytes.
    fs.writeFileSync(rawPath, toLines([makeEvent(0, "fresh-0"), makeEvent(1, "fresh-1")]));
    expect(fs.statSync(rawPath).size).toBeLessThan(prevOffset);
    let r = await tail.poll();
    expect(r.reset).toBe(true);
    expect(r.events.map((e) => e.text)).toEqual(["fresh-0", "fresh-1"]);
    expect(tail.lastSeq).toBe(1);
    expect(tail.stats.resets).toBe(1);

    // Missing file (without gz) yields a reset signal and a clean slate.
    fs.unlinkSync(rawPath);
    r = await tail.poll();
    expect(r.reset).toBe(true);
    expect(r.events).toEqual([]);
    expect(tail.lastSeq).toBe(-1);
    expect(tail.stats.resets).toBe(2);

    // Recreated file is read from byte 0 again.
    fs.writeFileSync(rawPath, toLines([makeEvent(0, "reborn")]));
    r = await tail.poll();
    expect(r.reset).toBe(false);
    expect(r.events.map((e) => e.text)).toEqual(["reborn"]);
    await tail.close();
  });

  it("reads remaining events from the gzipped timeline on finalization", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const gzPath = `${rawPath}.gz`;
    const tail = new TimelineTail(rawPath, { maxEventsPerPoll: 2 });

    const all = Array.from({ length: 6 }, (_, i) => makeEvent(i));
    fs.writeFileSync(rawPath, toLines(all.slice(0, 2)));
    const first = await tail.poll();
    expect(first.events.map((e) => e.seq)).toEqual([0, 1]);
    expect(first.done).toBe(false);

    fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(toLines(all), "utf8")));
    fs.unlinkSync(rawPath);

    const rest: number[] = [];
    let donePolls = 0;
    let done = false;
    for (let i = 0; i < 20; i++) {
      const r = await tail.poll();
      rest.push(...r.events.map((e) => e.seq));
      if (r.done) {
        done = true;
        donePolls++;
        break;
      }
    }
    expect(done).toBe(true);
    expect(donePolls).toBe(1);
    expect(rest).toEqual([2, 3, 4, 5]);
    expect(tail.isDone).toBe(true);
    expect(tail.lastSeq).toBe(5);

    const after = await tail.poll();
    expect(after).toEqual({ events: [], reset: false, done: true, malformedLines: 0 });
    await tail.close();
  });

  it("streams all events from gz when finalization happens before any raw poll", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const gzPath = `${rawPath}.gz`;
    const tail = new TimelineTail(rawPath, { maxEventsPerPoll: 3 });
    const all = Array.from({ length: 8 }, (_, i) => makeEvent(i));
    fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(toLines(all), "utf8")));

    const collected: number[] = [];
    let done = false;
    for (let i = 0; i < 20; i++) {
      const r = await tail.poll();
      collected.push(...r.events.map((e) => e.seq));
      if (r.done) {
        done = true;
        break;
      }
    }
    expect(done).toBe(true);
    expect(collected).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    await tail.close();
  });

  it("drops an overlong unterminated line and recovers at the next newline", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const tail = new TimelineTail(rawPath, { maxPendingChars: 16 });

    fs.appendFileSync(rawPath, "garbage-without-newline-".repeat(4));
    let r = await tail.poll();
    expect(r.events).toEqual([]);
    expect(r.malformedLines).toBe(1);

    fs.appendFileSync(rawPath, "\n{\"seq\":0}\n");
    r = await tail.poll();
    expect(r.events.map((e) => e.seq)).toEqual([0]);
    await tail.close();
  });

  it("close is idempotent and stops reading", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    fs.writeFileSync(rawPath, toLines([makeEvent(0)]));
    const tail = new TimelineTail(rawPath);
    await tail.poll();
    await tail.close();
    await tail.close();
    const after = await tail.poll();
    expect(after.events).toEqual([]);
    expect(after.done).toBe(true);
  });

  it("reads 10k synthetic events identically to the full reader with bounded polls", async () => {
    const dir = makeDir();
    const rawPath = path.join(dir, "timeline.jsonl");
    const total = 10_000;
    const events = Array.from({ length: total }, (_, i) => makeEvent(i, `synthetic-event-${i}`));
    const tail = new TimelineTail(rawPath);

    // Write in chunks and poll periodically; the tail must only read new bytes.
    const chunkSize = 500;
    const collected: TimelineEvent[] = [];
    let maxEventsInPoll = 0;
    let maxBytesDelta = 0;
    for (let start = 0; start < total; start += chunkSize) {
      fs.appendFileSync(rawPath, toLines(events.slice(start, start + chunkSize)));
      const beforeBytes = tail.stats.bytesRead;
      let progressed = true;
      while (progressed) {
        const r: TimelinePollResult = await tail.poll();
        progressed = r.events.length > 0;
        maxEventsInPoll = Math.max(maxEventsInPoll, r.events.length);
        collected.push(...r.events);
      }
      maxBytesDelta = Math.max(maxBytesDelta, tail.stats.bytesRead - beforeBytes);
    }
    // Drain any remaining buffered lines past the last append.
    for (let i = 0; i < 20 && collected.length < total; i++) {
      const r = await tail.poll();
      maxEventsInPoll = Math.max(maxEventsInPoll, r.events.length);
      collected.push(...r.events);
    }

    const fileSize = fs.statSync(rawPath).size;
    expect(collected).toHaveLength(total);
    expect(collected).toEqual(events);
    expect(collected).toEqual(readTimelineEventsLenient(rawPath));
    expect(tail.stats.bytesRead).toBe(fileSize);
    expect(maxEventsInPoll).toBeLessThanOrEqual(1000);
    expect(maxBytesDelta).toBeLessThanOrEqual(256 * 1024);
    expect(tail.stats.polls).toBeGreaterThanOrEqual(Math.ceil(total / 1000));
    expect(tail.stats.eventsEmitted).toBe(total);
    await tail.close();
  });
});
