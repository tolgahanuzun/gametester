import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError } from "../../src/contracts/errors.js";
import type { FindingClass } from "../../src/contracts/finding.js";
import { isTerminalState, type Verdict } from "../../src/contracts/run.js";
import { readTimelineEvents } from "../../src/evidence/recorder.js";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import {
  readZipEntryNames,
  registerSample,
  removeDir,
  sleep,
  startTestWorker,
  tempDir,
  waitForCondition,
  waitForTerminal,
} from "../helpers.js";

interface MatrixRow {
  scenario: string;
  state: "completed";
  verdict: Verdict;
  stop: string;
  findingClass?: FindingClass;
  findingTitleContains?: string;
  findingCategory?: string;
  minModelCalls?: number;
}

const matrix: MatrixRow[] = [
  { scenario: "dom-menu-smoke", state: "completed", verdict: "passed", stop: "goal_completed" },
  { scenario: "dom-menu-mobile", state: "completed", verdict: "passed", stop: "goal_completed" },
  {
    scenario: "dom-menu-clip-bug",
    state: "completed",
    verdict: "failed",
    stop: "goal_completed",
    findingClass: "confirmed",
    findingTitleContains: "UI overflow",
    findingCategory: "ux",
  },
  { scenario: "dom-menu-narrow-clean", state: "completed", verdict: "passed", stop: "goal_completed" },
  {
    scenario: "dom-menu-spotlight-bug",
    state: "completed",
    verdict: "failed",
    stop: "goal_completed",
    findingClass: "confirmed",
    findingTitleContains: "#spotlight-target",
  },
  { scenario: "dom-menu-spotlight-clean", state: "completed", verdict: "passed", stop: "goal_completed" },
  { scenario: "dom-menu-explore", state: "completed", verdict: "passed", stop: "goal_completed", minModelCalls: 2 },
  { scenario: "dom-menu-inject-explore", state: "completed", verdict: "passed", stop: "goal_completed", minModelCalls: 2 },
  { scenario: "canvas-puzzle-smoke", state: "completed", verdict: "passed", stop: "goal_completed" },
  { scenario: "canvas-puzzle-mobile", state: "completed", verdict: "passed", stop: "goal_completed" },
  {
    scenario: "canvas-puzzle-slow-next",
    state: "completed",
    verdict: "partial",
    stop: "goal_completed",
    findingClass: "observed_once",
    findingTitleContains: "probe.screen",
  },
  {
    scenario: "canvas-puzzle-lock-overlap",
    state: "completed",
    verdict: "partial",
    stop: "goal_completed",
    findingClass: "UX_review",
    findingTitleContains: "Lock graphic",
    findingCategory: "ux",
  },
  { scenario: "canvas-puzzle-explore", state: "completed", verdict: "passed", stop: "goal_completed", minModelCalls: 3 },
  { scenario: "keyboard-arcade-smoke", state: "completed", verdict: "passed", stop: "goal_completed" },
  { scenario: "webgl-box-smoke", state: "completed", verdict: "passed", stop: "goal_completed" },
  {
    scenario: "webgl-box-context-loss",
    state: "completed",
    verdict: "failed",
    stop: "goal_completed",
    findingClass: "confirmed",
    findingTitleContains: "contextLost",
  },
];

let dataDir: string;
let service: PlaytestService;
let worker: WorkerHandle;

beforeAll(() => {
  dataDir = tempDir("gqa-runs-");
  service = new PlaytestService({ dataDir });
  registerSample(service);
  worker = startTestWorker(dataDir);
});

afterAll(async () => {
  await worker.stop();
  service.close();
  removeDir(dataDir);
});

describe("full run matrix through durable worker", () => {
  it.each(matrix)(
    "$scenario -> $state/$verdict/$stop",
    async (row) => {
      const started = service.startRun({ projectId: "fixtures", scenarioId: row.scenario });
      expect(started.created).toBe(true);
      const run = await waitForTerminal(service, started.run.runId, 90000);
      expect(run.state).toBe(row.state);
      expect(run.verdict).toBe(row.verdict);
      expect(run.stopReason).toBe(row.stop);
      expect(run.finishedAt).not.toBeNull();

      if (row.minModelCalls !== undefined) {
        expect(run.modelCallsCount).toBeGreaterThanOrEqual(row.minModelCalls);
      }

      const findings = service.listFindings(run.runId, { limit: 50 }).findings;
      if (row.findingClass) {
        const match = findings.find((f) => f.class === row.findingClass);
        expect(match, `expected finding class ${row.findingClass}`).toBeTruthy();
        if (row.findingTitleContains) {
          expect(findings.some((f) => f.title.includes(row.findingTitleContains!))).toBe(true);
        }
        if (row.findingCategory) {
          expect(findings.some((f) => f.category === row.findingCategory)).toBe(true);
        }
        for (const f of findings) {
          expect(f.runId).toBe(run.runId);
          if (f.class === "confirmed" || f.class === "observed_once" || f.class === "UX_review") {
            expect(f.evidenceIds.length).toBeGreaterThan(0);
            for (const ref of f.evidenceIds) {
              expect(/^(obs_|art_|seq:)/.test(ref)).toBe(true);
            }
          }
        }
      } else {
        expect(findings).toHaveLength(0);
      }

      const runDir = path.join(dataDir, "runs", run.runId);
      expect(fs.existsSync(path.join(runDir, "report.md"))).toBe(true);
      expect(fs.existsSync(path.join(runDir, "findings.json"))).toBe(true);
      expect(fs.existsSync(path.join(runDir, "manifest.json"))).toBe(true);
      expect(fs.existsSync(path.join(runDir, "metrics.json"))).toBe(true);
      expect(fs.existsSync(path.join(runDir, "timeline.jsonl.gz"))).toBe(true);
      const report = fs.readFileSync(path.join(runDir, "report.md"), "utf-8");
      expect(report).toContain("## 1. Status / Build / Profile");
      expect(report).toContain("## 6. Limitations");
    },
    90000,
  );
});

describe("run control, idempotency, quota and export", () => {
  it("deduplicates identical idempotency keys and conflicts on different payloads", async () => {
    const first = service.startRun({
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      idempotencyKey: "e2e-idem-1",
    });
    expect(first.created).toBe(true);
    const second = service.startRun({
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      idempotencyKey: "e2e-idem-1",
    });
    expect(second.created).toBe(false);
    expect(second.run.runId).toBe(first.run.runId);
    expect(() =>
      service.startRun({
        projectId: "fixtures",
        scenarioId: "dom-menu-mobile",
        idempotencyKey: "e2e-idem-1",
      }),
    ).toThrow(ConflictError);
    await waitForTerminal(service, first.run.runId);
  }, 60000);

  it("enforces the disk quota by dropping screenshots but still completes the run", async () => {
    const started = service.startRun({ projectId: "fixtures", scenarioId: "dom-menu-tiny" });
    const run = await waitForTerminal(service, started.run.runId);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("passed");
    const metrics = JSON.parse(
      fs.readFileSync(path.join(dataDir, "runs", run.runId, "metrics.json"), "utf-8"),
    ) as { screenshotsDropped: number; screenshotsSaved: number };
    expect(metrics.screenshotsDropped).toBeGreaterThan(0);
    expect(metrics.screenshotsSaved).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "runs", run.runId, "report.md"))).toBe(true);
  }, 60000);

  it("cancels a running drag, releases inputs and produces a cancelled partial report", async () => {
    const started = service.startRun({ projectId: "fixtures", scenarioId: "canvas-puzzle-long-drag" });
    const runId = started.run.runId;
    const timelineRaw = path.join(dataDir, "runs", runId, "timeline.jsonl");
    await waitForCondition(
      () =>
        fs.existsSync(timelineRaw) &&
        fs.readFileSync(timelineRaw, "utf-8").includes('"type":"action.intent"'),
      20000,
      "drag action intent",
    );
    const cancel = service.cancelRun(runId);
    expect(cancel.alreadyTerminal).toBe(false);
    const run = await waitForTerminal(service, runId, 30000);
    expect(run.state).toBe("cancelled");
    expect(run.verdict).toBe("partial");
    expect(run.stopReason).toBe("user_cancel");
    const second = service.cancelRun(runId);
    expect(second.alreadyTerminal).toBe(true);

    const report = fs.readFileSync(path.join(dataDir, "runs", runId, "report.md"), "utf-8");
    expect(report).toContain("cancelled");
    expect(report).toContain("user_cancel");
    const events = readTimelineEvents(path.join(dataDir, "runs", runId, "timeline.jsonl.gz"));
    const aborted = events.find(
      (e) => e.type === "action.result" && e.error === "aborted" && e.dispatched === false,
    );
    expect(aborted).toBeTruthy();
    const stopped = events.find((e) => e.type === "run.stopped");
    expect(stopped && stopped.type === "run.stopped" ? stopped.stopReason : null).toBe("user_cancel");
  }, 60000);

  it("cancels queued runs immediately without a worker and still generates a report", async () => {
    const dir = tempDir("gqa-cancel-queued-");
    const svc = new PlaytestService({ dataDir: dir });
    try {
      registerSample(svc);
      const started = svc.startRun({ projectId: "fixtures", scenarioId: "keyboard-arcade-long-press" });
      const cancel = svc.cancelRun(started.run.runId);
      expect(cancel.run.state).toBe("cancelled");
      expect(cancel.run.verdict).toBe("partial");
      expect(cancel.run.stopReason).toBe("user_cancel");
      const report = svc.ensureRunReport(started.run.runId);
      expect(report).toContain("cancelled");
      expect(report).toContain("user_cancel");
    } finally {
      svc.close();
      removeDir(dir);
    }
  });

  it("exports a terminal run as an allowlisted ZIP and serves registered artifacts", async () => {
    const started = service.startRun({ projectId: "fixtures", scenarioId: "dom-menu-smoke" });
    const run = await waitForTerminal(service, started.run.runId);
    expect(run.verdict).toBe("passed");

    const exported = await service.exportReport(run.runId);
    expect(fs.existsSync(exported.zipPath)).toBe(true);
    expect(exported.zipSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exported.reportMarkdown).toContain("## 3. P0–P3 Findings");
    const entries = readZipEntryNames(fs.readFileSync(exported.zipPath));
    expect(entries).toContain("report.md");
    expect(entries).toContain("findings.json");
    expect(entries).toContain("manifest.json");
    expect(entries).toContain("metrics.json");
    expect(entries).toContain("timeline.jsonl.gz");
    expect(entries).toContain("checksums.sha256");
    expect(entries.some((e) => e.includes("storageState"))).toBe(false);
    expect(entries.some((e) => e.endsWith(".sqlite") || e.endsWith(".db"))).toBe(false);

    const zipArtifact = service.getArtifact(run.runId, exported.artifact.artifactId);
    expect(zipArtifact.kind).toBe("zip");
    expect(zipArtifact.preview.type).toBe("none");

    const artifacts = service.store.listArtifacts(run.runId);
    const thumb = artifacts.find((a) => a.kind === "thumbnail");
    expect(thumb).toBeTruthy();
    const thumbView = service.getArtifact(run.runId, thumb!.artifactId);
    expect(thumbView.preview.type).toBe("image");
    expect(thumbView.preview.dataUri).toMatch(/^data:image\/(webp|jpeg);base64,/);
    const thumbResource = service.readArtifactResource(run.runId, thumb!.artifactId);
    expect(["image/webp", "image/jpeg"]).toContain(thumbResource.mimeType);
    expect(thumbResource.blobBase64?.length).toBeGreaterThan(100);

    const reportResource = service.readReportResource(run.runId);
    expect(reportResource.text).toContain("AI Game Playtest Report");
    const findingsResource = service.readFindingsResource(run.runId);
    expect(Array.isArray(JSON.parse(findingsResource.text))).toBe(true);

    expect(() => service.getArtifact(run.runId, "art_doesnotexist")).toThrow(ForbiddenError);
    expect(() => service.getArtifact(run.runId, "../secret")).toThrow(ForbiddenError);
  }, 60000);
});

describe("run terminal state sanity", () => {
  afterEach(() => {
    // no-op: shared worker/service cleaned in afterAll
  });
  it("never leaves a non-terminal run after waitForTerminal", () => {
    for (const run of service.store.listRuns({ limit: 100 })) {
      expect(isTerminalState(run.state)).toBe(true);
    }
  });
});
