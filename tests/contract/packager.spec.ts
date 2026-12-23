import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listDeliverableFiles, packageRun } from "../../src/evidence/packager.js";
import { removeDir, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) removeDir(d);
});

function readZipEntryNames(buf: Buffer): string[] {
  // Parse the central directory (EOCD -> central headers).
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("EOCD not found");
  const total = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error("bad central header");
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    names.push(buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf-8"));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function seedRunDir(): string {
  const dir = tempDir("gqa-pkg-");
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "report.md"), "# Report\n");
  fs.writeFileSync(path.join(dir, "findings.json"), "[]");
  fs.writeFileSync(path.join(dir, "manifest.json"), "{}");
  fs.writeFileSync(path.join(dir, "metrics.json"), "{}");
  fs.writeFileSync(path.join(dir, "timeline.jsonl.gz"), Buffer.from([0x1f, 0x8b]));
  fs.writeFileSync(path.join(dir, "artifacts", "obs_000001_thumb.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
  // Files that must never be delivered:
  fs.writeFileSync(path.join(dir, "storageState.json"), '{"cookies":[{"value":"secret"}]}');
  fs.writeFileSync(path.join(dir, "secrets.txt"), "api_key=abc");
  fs.writeFileSync(path.join(dir, "qa.sqlite"), "sqlite");
  fs.writeFileSync(path.join(dir, "artifacts", "storageState.json"), "{}");
  return dir;
}

describe("delivery packager", () => {
  it("collects only allowlisted deliverables", () => {
    const dir = seedRunDir();
    const files = listDeliverableFiles(dir);
    expect(files).toEqual([
      "artifacts/obs_000001_thumb.jpg",
      "findings.json",
      "manifest.json",
      "metrics.json",
      "report.md",
      "timeline.jsonl.gz",
    ]);
    expect(files.some((f) => f.includes("storageState"))).toBe(false);
    expect(files).not.toContain("secrets.txt");
    expect(files).not.toContain("qa.sqlite");
  });

  it("builds an atomic ZIP with checksums and excludes secrets/storage state", async () => {
    const dir = seedRunDir();
    const out = path.join(tempDir("gqa-out-"), "result.zip");
    dirs.push(path.dirname(out));
    const result = await packageRun(dir, out);
    expect(fs.existsSync(out)).toBe(true);
    expect(result.entries).toContain("report.md");
    expect(result.entries).toContain("checksums.sha256");
    expect(result.entries).toContain("artifacts/obs_000001_thumb.jpg");
    expect(result.entries.some((e) => e.includes("storageState"))).toBe(false);
    expect(result.entries).not.toContain("secrets.txt");
    expect(result.entries).not.toContain("qa.sqlite");

    const zipBuf = fs.readFileSync(out);
    const names = readZipEntryNames(zipBuf);
    expect(names.sort()).toEqual([...result.entries].sort());
    expect(names.some((n) => n.includes("storageState"))).toBe(false);
    expect(crypto.createHash("sha256").update(zipBuf).digest("hex")).toBe(result.sha256);
    expect(fs.readdirSync(path.dirname(out)).some((f) => f.includes(".tmp-"))).toBe(false);

    const reportHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, "report.md"))).digest("hex");
    expect(result.checksums).toContain(`${reportHash}  report.md`);
    expect(result.checksums).not.toContain("storageState");
  });

  it("includes carried resume evidence in the ZIP and checksum manifest", async () => {
    const dir = seedRunDir();
    const rel = "artifacts/carried/artifact_from_run-a_screen.png";
    const bytes = Buffer.from("carried screenshot");
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), bytes);
    const out = path.join(tempDir("gqa-out-"), "carried.zip");
    dirs.push(path.dirname(out));
    const result = await packageRun(dir, out);
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    expect(result.entries).toContain(rel);
    expect(result.checksums).toContain(`${hash}  ${rel}`);
    expect(readZipEntryNames(fs.readFileSync(out))).toContain(rel);
  });
});
