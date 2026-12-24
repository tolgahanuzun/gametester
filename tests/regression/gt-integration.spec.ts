import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { validateManifestObject } from "../../src/contracts/manifest.js";
import { readTimelineEvents } from "../../src/evidence/recorder.js";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import {
  removeDir,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

interface CapturedRequest {
  raw: string;
  text: string;
  images: number;
}

interface MockProject {
  dir: string;
  service: PlaytestService;
  worker: WorkerHandle;
  requests: CapturedRequest[];
}

function extractUserContent(rawBody: string): CapturedRequest {
  let text = "";
  let images = 0;
  try {
    const parsed = JSON.parse(rawBody) as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const users = parsed.messages?.filter((m) => m.role === "user") ?? [];
    const user = users[users.length - 1];
    if (Array.isArray(user?.content)) {
      for (const part of user.content as Array<{ type?: string; text?: string }>) {
        if (part.type === "text" && typeof part.text === "string") text += part.text;
        if (part.type === "image_url") images++;
      }
    } else if (typeof user?.content === "string") {
      text = user.content;
    }
  } catch {
    /* keep raw only */
  }
  return { raw: rawBody, text, images };
}

function chatBody(content: unknown): string {
  return JSON.stringify({
    choices: [{ message: { content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 7, completion_tokens: 3 },
  });
}

interface MockProjectOptions {
  siteHtml: string;
  model?: Record<string, unknown>;
  preset?: Record<string, unknown>;
  scenario?: Record<string, unknown>;
  profiles?: unknown[];
  handler: (req: http.IncomingMessage, res: http.ServerResponse, index: number) => void;
}

async function startMockProject(options: MockProjectOptions): Promise<MockProject> {
  const dir = tempDir("gqa-integ-");
  const siteDir = path.join(dir, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), options.siteHtml, "utf-8");

  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf-8");
    });
    req.on("end", () => {
      requests.push(extractUserContent(raw));
      options.handler(req, res, requests.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("mock server bind failed");

  const projectId = `integ${Math.floor(Math.random() * 1e6)}`;
  const manifest = {
    version: 1,
    projectId,
    name: "GT integration mock project",
    model: {
      provider: "openai-compat",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      model: "mock-vlm",
      allowExternalModel: false,
      timeoutMs: 15000,
      maxRetries: 0,
      maxRetryDelayMs: 10,
      ...(options.model ?? {}),
    },
    profiles: options.profiles ?? [],
    presets: [
      {
        id: "explore",
        maxWallMs: 30000,
        maxActions: 5,
        maxModelCalls: 5,
        maxArtifactBytes: 25000000,
        maxIdleMs: 15000,
        ...(options.preset ?? {}),
      },
    ],
    targets: [
      {
        id: "site",
        type: "static-dir",
        dir: "./site",
        entry: "index.html",
      },
    ],
    scenarios: [
      {
        id: "explore-site",
        targetId: "site",
        mode: "explore",
        profile: "desktop",
        preset: "explore",
        goal: "Inspect the game screen visually",
        ...(options.scenario ?? {}),
      },
    ],
  };
  const manifestPath = path.join(dir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify(manifest), "utf-8");

  const service = new PlaytestService({ dataDir: dir });
  service.registerProject(manifestPath);
  const worker = startTestWorker(dir);
  cleanups.push(async () => {
    await worker.stop();
    service.close();
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    removeDir(dir);
  });
  return { dir, service, worker, requests };
}

async function startReplayProject(options: {
  siteHtml: string;
  steps: unknown[];
  profiles?: unknown[];
  profile?: string;
}): Promise<{ dir: string; service: PlaytestService; projectId: string; scenarioId: string }> {
  const dir = tempDir("gqa-replay-integ-");
  const siteDir = path.join(dir, "site");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), options.siteHtml, "utf-8");
  const projectId = `repl${Math.floor(Math.random() * 1e6)}`;
  const manifest = {
    version: 1,
    projectId,
    name: "GT integration replay project",
    model: { provider: "fake", allowExternalModel: false },
    profiles: options.profiles ?? [],
    presets: [
      {
        id: "short",
        maxWallMs: 20000,
        maxActions: 5,
        maxModelCalls: 0,
        maxArtifactBytes: 25000000,
        maxIdleMs: 15000,
      },
    ],
    targets: [
      {
        id: "site",
        type: "static-dir",
        dir: "./site",
        entry: "index.html",
      },
    ],
    scenarios: [
      {
        id: "replay-site",
        targetId: "site",
        mode: "replay",
        profile: options.profile ?? "desktop",
        preset: "short",
        steps: options.steps,
      },
    ],
  };
  const manifestPath = path.join(dir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify(manifest), "utf-8");
  const service = new PlaytestService({ dataDir: dir });
  service.registerProject(manifestPath);
  const worker = startTestWorker(dir);
  cleanups.push(async () => {
    await worker.stop();
    service.close();
    removeDir(dir);
  });
  return { dir, service, projectId, scenarioId: "replay-site" };
}

describe("GT-04/GT-05 visual-only pipeline and deduped frames", () => {
  it("never leaks probe data to the model, keeps sending the ephemeral frame after dedup, and separates model findings from fixture self-reports", async () => {
    const siteHtml = `<!doctype html><html><head><title>Visual Site</title></head><body>
<h1>Visual Site</h1>
<script>
  window.__GAME_QA_PROBE__ = {
    ready: true,
    screen: "menu",
    secret: "PROBE_SECRET_GT05",
    hint: { kind: "tap", at: { x: 0.5, y: 0.5 } },
    visualIssues: [
      { title: "Fixture self report visual issue", description: "Fixture reports overlap", severity: "P2" }
    ]
  };
</script>
</body></html>`;
    const project = await startMockProject({
      siteHtml,
      handler: (_req, res, index) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (index === 1) {
          res.end(
            chatBody({
              plan: [{ action: { kind: "wait", durationMs: 250 }, description: "settle" }],
              done: false,
              confidence: 0.9,
              proposedFindings: [
                {
                  severity: "P2",
                  confidence: "medium",
                  title: "Model sees overlapping HUD",
                  expected: "HUD clear of the score",
                  observed: "HUD covers the score",
                  observationId: "obs_000001",
                },
              ],
            }),
          );
          return;
        }
        res.end(chatBody({ plan: [], done: true, confidence: 0.9 }));
      },
    });

    const started = project.service.startRun({
      projectId: project.service.listProjects()[0]!.projectId,
      scenarioId: "explore-site",
    });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");

    // Two model calls: initial frame and the post-wait (perceptually identical) frame.
    expect(project.requests.length).toBeGreaterThanOrEqual(2);
    for (const req of project.requests) {
      expect(req.images, "every model call must include the current frame").toBeGreaterThanOrEqual(1);
      expect(req.text).not.toContain("PROBE_SECRET_GT05");
      expect(req.text).not.toContain("Fixture self report visual issue");
      expect(req.text).not.toContain('"probe"');
    }

    const runDir = path.join(project.dir, "runs", run.runId);
    const events = readTimelineEvents(path.join(runDir, "timeline.jsonl.gz"));
    const obsEvents = events.filter((e) => e.type === "observation.captured");
    expect(obsEvents.length).toBeGreaterThanOrEqual(2);
    const duplicate = obsEvents.find(
      (e) => e.type === "observation.captured" && e.duplicateOfPrevious === true,
    );
    expect(duplicate, "second identical frame should be deduped on disk").toBeTruthy();
    if (duplicate && duplicate.type === "observation.captured") {
      expect(duplicate.artifactId, "duplicate frame keeps canonical evidence ref").toBeTruthy();
    }

    const findings = project.service.listFindings(run.runId, { limit: 50 }).findings;
    const modelFinding = findings.find((f) => f.title === "Model sees overlapping HUD");
    expect(modelFinding).toBeTruthy();
    expect(modelFinding!.class).toBe("UX_review");
    expect(modelFinding!.category).toBe("ux");
    expect(modelFinding!.validationNote ?? "").toContain("Model-proposed visual finding");
    expect(modelFinding!.evidenceIds.length).toBeGreaterThan(0);
    for (const ref of modelFinding!.evidenceIds) expect(ref.startsWith("obs_")).toBe(true);

    const fixtureFinding = findings.find((f) => f.title === "Fixture self report visual issue");
    expect(fixtureFinding).toBeTruthy();
    expect(fixtureFinding!.validationNote ?? "").toContain(
      "Fixture self-report from probe.visualIssues",
    );
    expect(fixtureFinding!.validationNote).not.toBe(modelFinding!.validationNote);
    expect(run.verdict).not.toBe("passed");
  }, 90000);
});

describe("GT-06 model budget accounting and hard deadline", () => {
  it("cannot send a second HTTP request when maxModelCalls=1 and the first response is 429", async () => {
    const project = await startMockProject({
      siteHtml: "<!doctype html><html><body><h1>Retry Budget Site</h1></body></html>",
      model: { maxRetries: 3, maxRetryDelayMs: 10 },
      preset: { maxModelCalls: 1, maxWallMs: 20000 },
      handler: (_req, res) => {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: "rate limited" }));
      },
    });
    const started = project.service.startRun({
      projectId: project.service.listProjects()[0]!.projectId,
      scenarioId: "explore-site",
    });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(project.requests).toHaveLength(1);
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("budget_limit");
    expect(run.verdict).toBe("partial");
    expect(run.modelCallsCount).toBe(0);
    const metrics = JSON.parse(
      fs.readFileSync(path.join(project.dir, "runs", run.runId, "metrics.json"), "utf-8"),
    ) as { decisionCount: number; attemptCount: number };
    expect(metrics.decisionCount).toBe(0);
    expect(metrics.attemptCount).toBe(1);
    const findings = project.service.listFindings(run.runId, { limit: 50 }).findings;
    expect(findings.some((f) => f.title === "Model provider error")).toBe(false);
  }, 60000);

  it("tracks retries as HTTP attempts separately from decisions", async () => {
    const project = await startMockProject({
      siteHtml: "<!doctype html><html><body><h1>Retry Attempts Site</h1></body></html>",
      model: { maxRetries: 2, maxRetryDelayMs: 10 },
      preset: { maxModelCalls: 3, maxWallMs: 20000 },
      handler: (_req, res, index) => {
        if (index === 1) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
          res.end(JSON.stringify({ error: "rate limited" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(chatBody({ plan: [], done: true, confidence: 0.9 }));
      },
    });
    const started = project.service.startRun({
      projectId: project.service.listProjects()[0]!.projectId,
      scenarioId: "explore-site",
    });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(project.requests).toHaveLength(2);
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("exploration_completed");
    expect(run.goalVerification).toBe("not_configured");
    expect(run.modelCallsCount).toBe(1);
    const metrics = JSON.parse(
      fs.readFileSync(path.join(project.dir, "runs", run.runId, "metrics.json"), "utf-8"),
    ) as { decisionCount: number; attemptCount: number };
    expect(metrics.decisionCount).toBe(1);
    expect(metrics.attemptCount).toBe(2);
  }, 60000);

  it("aborts an in-flight model request at the hard wall deadline and still finalizes within a bounded grace", async () => {
    const project = await startMockProject({
      siteHtml: "<!doctype html><html><body><h1>Deadline Site</h1></body></html>",
      model: { timeoutMs: 15000, maxRetries: 0 },
      preset: { maxWallMs: 2500, maxModelCalls: 5 },
      handler: (_req, res) => {
        const timer = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(chatBody({ plan: [], done: true }));
        }, 8000);
        res.on("close", () => clearTimeout(timer));
      },
    });
    const begin = Date.now();
    const started = project.service.startRun({
      projectId: project.service.listProjects()[0]!.projectId,
      scenarioId: "explore-site",
    });
    const run = await waitForTerminal(project.service, started.run.runId, 20000);
    const duration = Date.now() - begin;
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("time_limit");
    expect(run.verdict).toBe("partial");
    expect(run.finishedAt).not.toBeNull();
    expect(duration).toBeLessThan(7000);
    const runDir = path.join(project.dir, "runs", run.runId);
    expect(fs.existsSync(path.join(runDir, "report.md"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "timeline.jsonl.gz"))).toBe(true);
  }, 30000);
});

describe("GT-02 console.warn and policy-blocked third-party traffic", () => {
  it("does not fail a run for console.warn or blocked third-party analytics/ad requests", async () => {
    const project = await startReplayProject({
      siteHtml: `<!doctype html><html><head><title>Warn Site</title></head><body><h1>Warn Site</h1>
<script>
  console.warn("warn-only-message");
  fetch("https://example.com/ad.js").catch(function () {});
  var img = new Image();
  img.src = "https://example.com/pixel.png";
</script></body></html>`,
      steps: [
        {
          description: "Wait while blocked third-party requests and a console warning occur",
          action: { kind: "wait", durationMs: 500 },
          postcondition: { type: "textVisible", text: "Warn Site" },
        },
      ],
    });
    const started = project.service.startRun({ projectId: project.projectId, scenarioId: project.scenarioId });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("goal_completed");
    expect(run.verdict).toBe("passed");
    const findings = project.service.listFindings(run.runId, { limit: 50 }).findings;
    expect(findings).toHaveLength(0);
    const metrics = JSON.parse(
      fs.readFileSync(path.join(project.dir, "runs", run.runId, "metrics.json"), "utf-8"),
    ) as { consoleErrors: number; networkBlockedByPolicy: number };
    expect(metrics.consoleErrors).toBe(0);
    expect(metrics.networkBlockedByPolicy).toBeGreaterThanOrEqual(1);
  }, 60000);

  it("reports a first-party resource failure as a confirmed technical finding", async () => {
    const project = await startReplayProject({
      siteHtml: `<!doctype html><html><head><title>Asset Site</title></head><body><h1>Asset Site</h1>
<script>fetch("/missing.json").catch(function () {});</script></body></html>`,
      steps: [
        {
          description: "Wait while a first-party asset returns 404",
          action: { kind: "wait", durationMs: 600 },
          postcondition: { type: "textVisible", text: "Asset Site" },
        },
      ],
    });
    const started = project.service.startRun({ projectId: project.projectId, scenarioId: project.scenarioId });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("failed");
    const findings = project.service.listFindings(run.runId, { limit: 50 }).findings;
    const asset = findings.find((f) => f.title.includes("Critical game resource failed"));
    expect(asset).toBeTruthy();
    expect(asset!.class).toBe("confirmed");
    expect(asset!.category).toBe("technical");
    expect(asset!.evidenceIds.length).toBeGreaterThan(0);
  }, 60000);
});

describe("GT-08 single postcondition failure on a terminal replay route", () => {
  it("keeps a single failing final-step probe postcondition as observed_once/medium + partial", async () => {
    const project = await startReplayProject({
      siteHtml: `<!doctype html><html><head><title>Single Failure Site</title></head><body><h1>Single Failure Site</h1>
<script>window.__GAME_QA_PROBE__ = { ready: true, screen: "menu" };</script></body></html>`,
      steps: [
        {
          description: "Only step fails its probe postcondition once",
          action: { kind: "wait", durationMs: 60 },
          postcondition: { type: "probe", path: "screen", op: "eq", value: "missing" },
        },
      ],
    });
    const started = project.service.startRun({ projectId: project.projectId, scenarioId: project.scenarioId });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("goal_completed");
    expect(run.verdict).toBe("partial");
    const findings = project.service.listFindings(run.runId, { limit: 50 }).findings;
    const finding = findings.find((f) => f.title.includes("probe.screen"));
    expect(finding).toBeTruthy();
    expect(finding!.class).toBe("observed_once");
    expect(finding!.confidence).toBe("medium");
  }, 60000);
});

describe("driver fidelity settings", () => {
  it("defaults profiles to en-US + muted audio and honors a configured locale", async () => {
    const parsed = validateManifestObject({
      version: 1,
      projectId: "fidelity",
      name: "Fidelity",
      targets: [{ id: "t", type: "static-dir", dir: "./game" }],
      scenarios: [{ id: "s", targetId: "t", mode: "smoke" }],
      profiles: [
        {
          id: "german",
          viewport: { width: 800, height: 600 },
          deviceScaleFactor: 1,
          isMobile: false,
          hasTouch: false,
          locale: "de-DE",
          audioMuted: false,
        },
      ],
    });
    expect(parsed.profiles.get("desktop")!.locale).toBe("en-US");
    expect(parsed.profiles.get("desktop")!.audioMuted).toBe(true);
    expect(parsed.profiles.get("german")!.locale).toBe("de-DE");
    expect(parsed.profiles.get("german")!.audioMuted).toBe(false);

    const project = await startReplayProject({
      siteHtml: `<!doctype html><html><head><title>Locale Site</title></head><body>
<h1 id="lang">Locale</h1>
<script>document.getElementById("lang").textContent = "Lang:" + navigator.language;</script>
</body></html>`,
      profiles: [
        {
          id: "german",
          viewport: { width: 800, height: 600 },
          deviceScaleFactor: 1,
          isMobile: false,
          hasTouch: false,
          locale: "de-DE",
          audioMuted: false,
        },
      ],
      profile: "german",
      steps: [
        {
          description: "Wait for the localized page",
          action: { kind: "wait", durationMs: 200 },
          postcondition: { type: "textVisible", text: "Lang:de-DE" },
        },
      ],
    });
    const started = project.service.startRun({ projectId: project.projectId, scenarioId: project.scenarioId });
    const run = await waitForTerminal(project.service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("passed");
  }, 60000);
});
