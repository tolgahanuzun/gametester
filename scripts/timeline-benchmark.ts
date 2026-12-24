import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TimelineEvent } from "../src/contracts/timeline.js";
import { readTimelineEventsLenient } from "../src/evidence/recorder.js";
import { TimelineTail } from "../src/evidence/timeline-tail.js";

function arg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]!;
  return fallback;
}

const totalEvents = Math.max(1, Math.floor(Number(arg("--events", "10000")) || 10000));
const defaultChunk = Math.max(25, Math.ceil(totalEvents / 400));
const chunkSize = Math.max(1, Math.floor(Number(arg("--chunk", String(defaultChunk))) || defaultChunk));
const pollLimit = Math.max(1000, totalEvents * 2);

function makeEvent(seq: number): TimelineEvent {
  return {
    schemaVersion: 1,
    runId: "run_benchmark",
    seq,
    tMs: seq * 10,
    utc: new Date(Date.UTC(2026, 0, 1) + seq * 10).toISOString(),
    type: "console.event",
    level: "info",
    text: `synthetic-timeline-event-${seq}`,
  };
}

/** Deterministic chunks of complete JSONL lines, precomputed before timing. */
const chunks: string[] = [];
for (let start = 0; start < totalEvents; start += chunkSize) {
  let text = "";
  const end = Math.min(totalEvents, start + chunkSize);
  for (let seq = start; seq < end; seq++) text += `${JSON.stringify(makeEvent(seq))}\n`;
  chunks.push(text);
}

interface PhaseResult {
  bytesRead: number;
  fileSize: number;
  parsedEvents: number;
  polls: number;
  elapsedMs: number;
  peakRssDeltaBytes: number;
  finalEvents: number;
  resets: number;
}

function legacyPhase(rawPath: string): PhaseResult {
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  let bytesRead = 0;
  let parsedEvents = 0;
  let polls = 0;
  let finalEvents = 0;
  const started = performance.now();
  let writtenBytes = 0;
  for (const chunk of chunks) {
    fs.appendFileSync(rawPath, chunk);
    writtenBytes += Buffer.byteLength(chunk, "utf8");
    // Legacy path re-reads and re-parses the entire growing file on every poll.
    bytesRead += writtenBytes;
    const events = readTimelineEventsLenient(rawPath);
    parsedEvents += events.length;
    finalEvents = events.length;
    polls++;
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  const elapsedMs = performance.now() - started;
  return {
    bytesRead,
    fileSize: writtenBytes,
    parsedEvents,
    polls,
    elapsedMs,
    peakRssDeltaBytes: Math.max(0, peakRss - baselineRss),
    finalEvents,
    resets: 0,
  };
}

async function incrementalPhase(rawPath: string): Promise<PhaseResult> {
  const tail = new TimelineTail(rawPath);
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  let finalEvents = 0;
  let polls = 0;
  let resets = 0;
  const started = performance.now();
  let writtenEvents = 0;
  for (const chunk of chunks) {
    fs.appendFileSync(rawPath, chunk);
    writtenEvents += chunk.split("\n").length - 1;
    // Drain until this chunk's events have been consumed (bounded per poll).
    for (let guard = 0; guard < pollLimit; guard++) {
      const r = await tail.poll();
      polls++;
      finalEvents += r.events.length;
      if (r.reset) resets++;
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
      if (finalEvents >= writtenEvents || r.events.length === 0) break;
    }
  }
  const elapsedMs = performance.now() - started;
  const stats = tail.stats;
  const result: PhaseResult = {
    bytesRead: stats.bytesRead,
    fileSize: fs.statSync(rawPath).size,
    parsedEvents: stats.linesParsed,
    polls,
    elapsedMs,
    peakRssDeltaBytes: Math.max(0, peakRss - baselineRss),
    finalEvents,
    resets,
  };
  await tail.close();
  return result;
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gqa-timeline-bench-"));
const legacyPath = path.join(dataDir, "legacy.jsonl");
const incrementalPath = path.join(dataDir, "incremental.jsonl");
try {
  const legacy = legacyPhase(legacyPath);
  const incremental = await incrementalPhase(incrementalPath);
  const output = {
    events: totalEvents,
    chunkSize,
    chunks: chunks.length,
    legacy,
    incremental,
    bytesReadRatio: incremental.bytesRead === 0 ? null : legacy.bytesRead / incremental.bytesRead,
    equalFinalCount: legacy.finalEvents === incremental.finalEvents,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}
