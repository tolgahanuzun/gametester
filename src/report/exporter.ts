import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Finding } from "../contracts/finding.js";
import type { Manifest, Preset, Profile, Scenario } from "../contracts/manifest.js";
import type { Run } from "../contracts/run.js";
import { renderReport, type ReportMetrics } from "./markdown.js";
import type { ArtifactKind } from "../runner/store.js";

export const TOOL_VERSION = "0.1.0";

export interface ExportFile {
  relPath: string;
  kind: ArtifactKind;
  mime: string;
  bytes: number;
  sha256: string;
}

export interface BuildExportsInput {
  run: Run;
  manifest: Manifest;
  scenario: Scenario;
  profile: Profile;
  preset: Preset;
  findings: Finding[];
  metrics: ReportMetrics;
  buildDigest: string | null;
  targetType: string;
  targetUrlRedacted: string;
  runDir: string;
  toolVersion?: string;
}

export interface BuiltExports {
  files: ExportFile[];
  reportMarkdown: string;
  findings: Finding[];
  manifestJson: Record<string, unknown>;
  metrics: ReportMetrics;
}

export function sha256Buffer(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

import { writeFileAtomic } from "../util/atomic-file.js";
export { writeFileAtomic };

function fileRecord(runDir: string, relPath: string, kind: ArtifactKind, mime: string): ExportFile | null {
  const abs = path.join(runDir, relPath);
  if (!fs.existsSync(abs)) return null;
  const buf = fs.readFileSync(abs);
  return { relPath, kind, mime, bytes: buf.byteLength, sha256: sha256Buffer(buf) };
}

export function buildManifestJson(input: BuildExportsInput): Record<string, unknown> {
  return {
    tool: "gameplay-qa",
    version: input.toolVersion ?? TOOL_VERSION,
    generatedAt: new Date().toISOString(),
    run: {
      runId: input.run.runId,
      batchId: input.run.batchId,
      projectId: input.run.projectId,
      targetId: input.run.targetId,
      scenarioId: input.run.scenarioId,
      presetId: input.run.presetId,
      profileId: input.run.profileId,
      mode: input.run.mode,
      state: input.run.state,
      verdict: input.run.verdict,
      stopReason: input.run.stopReason,
      goalVerification: input.run.goalVerification ?? null,
      startedAt: input.run.startedAt,
      finishedAt: input.run.finishedAt,
      elapsedWallMs: input.run.elapsedWallMs,
      actionsCount: input.run.actionsCount,
      modelCallsCount: input.run.modelCallsCount,
      artifactBytes: input.run.artifactBytes,
      errorMessage: input.run.errorMessage ?? null,
    },
    project: { projectId: input.manifest.projectId, name: input.manifest.name },
    target: {
      id: input.run.targetId,
      type: input.targetType,
      url: input.targetUrlRedacted,
      buildDigest: input.buildDigest,
    },
    scenario: {
      id: input.scenario.id,
      mode: input.scenario.mode,
      goal: input.scenario.goal ?? null,
      allowReload: input.scenario.allowReload,
    },
    profile: input.profile,
    preset: input.preset,
    ...(input.metrics.modelConfig ? { modelConfig: input.metrics.modelConfig } : {}),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      mobileEmulationNote: input.profile.isMobile || input.profile.hasTouch
        ? "Chromium mobile emulation; not a physical device"
        : null,
    },
    limits: {
      note: "Declarative actions only; no arbitrary navigation, evaluate, shell or CDP passthrough.",
    },
  };
}

/** Writes report.md, findings.json, manifest.json, metrics.json atomically. */
export function writeRunExports(input: BuildExportsInput): BuiltExports {
  const generatedAt = new Date().toISOString();
  const reportMarkdown = renderReport({
    run: input.run,
    manifest: input.manifest,
    scenario: input.scenario,
    profile: input.profile,
    preset: input.preset,
    findings: input.findings,
    metrics: input.metrics,
    buildDigest: input.buildDigest,
    targetType: input.targetType,
    targetUrlRedacted: input.targetUrlRedacted,
    generatedAt,
    toolVersion: input.toolVersion ?? TOOL_VERSION,
  });
  const manifestJson = buildManifestJson(input);

  writeFileAtomic(path.join(input.runDir, "report.md"), reportMarkdown);
  writeFileAtomic(path.join(input.runDir, "findings.json"), JSON.stringify(input.findings, null, 2));
  writeFileAtomic(path.join(input.runDir, "manifest.json"), JSON.stringify(manifestJson, null, 2));
  writeFileAtomic(path.join(input.runDir, "metrics.json"), JSON.stringify(input.metrics, null, 2));

  const files: ExportFile[] = [];
  const push = (f: ExportFile | null) => {
    if (f) files.push(f);
  };
  push(fileRecord(input.runDir, "report.md", "report", "text/markdown"));
  push(fileRecord(input.runDir, "findings.json", "report", "application/json"));
  push(fileRecord(input.runDir, "manifest.json", "manifest", "application/json"));
  push(fileRecord(input.runDir, "metrics.json", "report", "application/json"));
  push(fileRecord(input.runDir, "timeline.jsonl.gz", "timeline", "application/gzip"));
  return { files, reportMarkdown, findings: input.findings, manifestJson, metrics: input.metrics };
}
