import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import YAML from "yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readTimelineEvents } from "../../src/evidence/recorder.js";
import { waitForReady } from "../../src/drivers/chromium/readiness.js";
import { FakeProvider } from "../../src/policies/providers/fake-provider.js";
import { PlaytestService } from "../../src/runner/service.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import { validateFindings, type EvidenceUniverse } from "../../src/report/validator.js";
import type { Finding } from "../../src/contracts/finding.js";
import {
  removeDir,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

function writeSite(root: string, name: string, html: string): void {
  const dir = path.join(root, "sites", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.html"), html);
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("GT-01/02/08 regression", () => {
  it("labels FakeProvider as a deterministic CI fixture, not a real model", () => {
    const provider = new FakeProvider();
    expect(provider.fixtureProvider).toBe(true);
    expect(provider.label).toContain("CI fixture provider");
    expect(provider.label).toContain("not a real model");
  });

  it("downgrades findings whose artifact is unregistered or not linked to the cited observation", () => {
    const base: Finding = {
      findingId: "fnd_reg1",
      runId: "run_reg0001",
      class: "confirmed",
      severity: "P1",
      confidence: "high",
      category: "technical",
      title: "Bug",
      description: "Something broke",
      evidenceIds: ["obs_000001", "art_000001"],
      reproduction: null,
      validationNote: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const universe: EvidenceUniverse = {
      runId: "run_reg0001",
      observationIds: new Set(["obs_000001"]),
      artifactIds: new Set(["art_000001"]),
      timelineSeqs: new Set([0]),
      artifacts: new Map([["art_000001", { relPath: "shots/a.jpg", registered: true }]]),
      observationArtifacts: new Map([["obs_000001", new Set<string>()]]),
    };
    expect(validateFindings([base], universe).findings[0]!.class).toBe("hypothesis");
    expect(
      validateFindings([base], {
        ...universe,
        observationArtifacts: new Map([["obs_000001", new Set(["art_000001"])]]),
      }).findings[0]!.class,
    ).toBe("confirmed");
  });
});

describe("readiness phase distinction", () => {
  it("reports error immediately and distinguishes splash, blank and active pages", async () => {
    const browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const page = await browser.newPage();

    await page.setContent('<!doctype html><html><body><div class="error-screen">Fatal error: WebGL not supported</div></body></html>');
    const error = await waitForReady(page, 2000);
    expect(error.ready).toBe(false);
    expect(error.phase).toBe("error");

    await page.setContent('<!doctype html><html><body><div class="splash">Loading...</div></body></html>');
    const splash = await waitForReady(page, 250);
    expect(splash.ready).toBe(false);
    expect(splash.detail).toContain("splash");

    await page.setContent("<!doctype html><html><body></body></html>");
    const blank = await waitForReady(page, 250);
    expect(blank.ready).toBe(false);
    expect(blank.detail).toContain("blank");

    await page.setContent("<!doctype html><html><body><h1>Playable</h1></body></html>");
    const active = await waitForReady(page, 2000);
    expect(active.ready).toBe(true);
    expect(active.phase).toBe("active");
  }, 30000);
});

interface FakeProject {
  dir: string;
  service: PlaytestService;
  worker: WorkerHandle;
}

let fakeProject: FakeProject;

beforeAll(() => {
  const dir = tempDir("gqa-reg-");
  writeSite(
    dir,
    "explore",
    `<!doctype html><html><head><title>Explore Site</title></head><body><h1>Explore Site</h1>
<script>window.__GAME_QA_PROBE__ = { ready: true, screen: "complete", never: false };</script>
</body></html>`,
  );
  writeSite(
    dir,
    "error",
    `<!doctype html><html><head><title>Error Site</title></head><body><h1>Error Site</h1>
<script>
  window.__GAME_QA_PROBE__ = { ready: true, screen: "menu" };
  setTimeout(function () { throw new Error("boom-uncaught"); }, 50);
</script>
</body></html>`,
  );
  writeSite(
    dir,
    "postcond",
    `<!doctype html><html><head><title>Postcondition Site</title></head><body><h1>Postcondition Site</h1>
<script>window.__GAME_QA_PROBE__ = { ready: true, screen: "menu" };</script>
</body></html>`,
  );
  writeSite(
    dir,
    "repeat",
    `<!doctype html><html><head><title>Repeat Site</title></head><body><h1>Repeat Site</h1>
<script>window.__GAME_QA_PROBE__ = { ready: true, screen: "menu" };</script>
</body></html>`,
  );
  writeSite(
    dir,
    "overflow",
    `<!doctype html><html><head><title>Overflow Site</title></head><body>
<div id="wide" style="width:3000px;height:40px">Wide</div>
<p>Overflow Site</p>
<script>window.__GAME_QA_PROBE__ = { ready: true, screen: "menu" };</script>
</body></html>`,
  );

  const manifest = {
    version: 1,
    projectId: "regproj",
    name: "GT-01/02/08 Regression Project",
    model: { provider: "fake", allowExternalModel: false },
    presets: [
      {
        id: "explore",
        maxWallMs: 15000,
        maxActions: 5,
        maxModelCalls: 2,
        maxArtifactBytes: 25000000,
        maxIdleMs: 15000,
      },
    ],
    targets: [
      { id: "explore-site", type: "static-dir", dir: "./sites/explore", entry: "index.html" },
      { id: "error-site", type: "static-dir", dir: "./sites/error", entry: "index.html" },
      { id: "postcond-site", type: "static-dir", dir: "./sites/postcond", entry: "index.html" },
      { id: "repeat-site", type: "static-dir", dir: "./sites/repeat", entry: "index.html" },
      { id: "overflow-site", type: "static-dir", dir: "./sites/overflow", entry: "index.html" },
    ],
    scenarios: [
      {
        id: "explore-zero-impossible",
        targetId: "explore-site",
        mode: "explore",
        profile: "desktop",
        preset: "explore",
        goal: "Reach a state that never happens",
        observationMode: "fixture",
        terminalPostcondition: { type: "probe", path: "never", op: "eq", value: true },
      },
      {
        id: "explore-zero-no-verifier",
        targetId: "explore-site",
        mode: "explore",
        profile: "desktop",
        preset: "explore",
        goal: "Reach level 2",
        observationMode: "fixture",
      },
      {
        id: "uncaught-error",
        targetId: "error-site",
        mode: "replay",
        profile: "desktop",
        steps: [
          {
            description: "Wait while the page throws an uncaught error",
            action: { kind: "wait", durationMs: 300 },
            postcondition: { type: "textVisible", text: "Error Site" },
          },
        ],
      },
      {
        id: "single-probe-failure",
        targetId: "postcond-site",
        mode: "replay",
        profile: "desktop",
        steps: [
          {
            description: "Probe mismatch once",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "probe", path: "screen", op: "eq", value: "missing" },
          },
          {
            description: "Settle on a passing postcondition",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "textVisible", text: "Postcondition Site" },
          },
        ],
      },
      {
        id: "repeated-probe-failure",
        targetId: "repeat-site",
        mode: "replay",
        profile: "desktop",
        steps: [
          {
            description: "Probe mismatch first time",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "probe", path: "screen", op: "eq", value: "missing" },
          },
          {
            description: "Probe mismatch second time",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "probe", path: "screen", op: "eq", value: "missing" },
          },
          {
            description: "Settle on a passing postcondition",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "textVisible", text: "Repeat Site" },
          },
        ],
      },
      {
        id: "single-layout-failure",
        targetId: "overflow-site",
        mode: "replay",
        profile: "desktop",
        steps: [
          {
            description: "Wide element overflows the viewport",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "noHorizontalOverflow", selector: "#wide" },
          },
          {
            description: "Settle on a passing postcondition",
            action: { kind: "wait", durationMs: 60 },
            postcondition: { type: "textVisible", text: "Overflow Site" },
          },
        ],
      },
    ],
  };
  const manifestPath = path.join(dir, "reg-manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify(manifest));
  const service = new PlaytestService({ dataDir: dir });
  service.registerProject(manifestPath);
  const worker = startTestWorker(dir);
  fakeProject = { dir, service, worker };
});

afterAll(async () => {
  await fakeProject.worker.stop();
  fakeProject.service.close();
  removeDir(fakeProject.dir);
});

describe("verdict, telemetry and postcondition semantics", () => {
  it("never passes a 0-action explore run without a verified terminal goal", async () => {
    for (const scenarioId of ["explore-zero-impossible", "explore-zero-no-verifier"]) {
      const started = fakeProject.service.startRun({ projectId: "regproj", scenarioId });
      const run = await waitForTerminal(fakeProject.service, started.run.runId, 45000);
      expect(run.state).toBe("completed");
      expect(run.stopReason).toBe(scenarioId === "explore-zero-impossible" ? "goal_completed" : "exploration_completed");
      expect(run.goalVerification).toBe(scenarioId === "explore-zero-impossible" ? "verified_fail" : "not_configured");
      expect(run.actionsCount).toBe(0);
      expect(run.verdict).not.toBe("passed");
      expect(run.verdict).toBe("partial");
    }
    const started = fakeProject.service.startRun({ projectId: "regproj", scenarioId: "explore-zero-impossible" });
    const run = await waitForTerminal(fakeProject.service, started.run.runId, 45000);
    const findings = fakeProject.service.listFindings(run.runId, { limit: 50 }).findings;
    expect(findings.some((f) => f.class === "observed_once" && f.title.includes("probe.never"))).toBe(true);
  }, 90000);

  it("turns an uncaught page error into a confirmed finding with evidence and a failed verdict", async () => {
    const started = fakeProject.service.startRun({ projectId: "regproj", scenarioId: "uncaught-error" });
    const run = await waitForTerminal(fakeProject.service, started.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("goal_completed");
    expect(run.verdict).toBe("failed");
    const findings = fakeProject.service.listFindings(run.runId, { limit: 50 }).findings;
    const errorFinding = findings.find((f) => f.title.includes("Uncaught JavaScript error: boom-uncaught"));
    expect(errorFinding).toBeTruthy();
    expect(errorFinding!.class).toBe("confirmed");
    expect(errorFinding!.severity).toBe("P1");
    expect(errorFinding!.category).toBe("technical");
    expect(errorFinding!.evidenceIds.length).toBeGreaterThan(0);
    expect(errorFinding!.evidenceIds.every((id) => /^(obs_|art_|seq:)/.test(id))).toBe(true);
  }, 60000);

  it("keeps a single non-layout postcondition failure as observed_once/medium", async () => {
    const started = fakeProject.service.startRun({ projectId: "regproj", scenarioId: "single-probe-failure" });
    const run = await waitForTerminal(fakeProject.service, started.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(run.verdict).toBe("partial");
    const findings = fakeProject.service.listFindings(run.runId, { limit: 50 }).findings;
    const finding = findings.find((f) => f.title.includes("probe.screen"));
    expect(finding).toBeTruthy();
    expect(finding!.class).toBe("observed_once");
    expect(finding!.confidence).toBe("medium");
  }, 60000);

  it("confirms repeated probe failures and single deterministic layout failures", async () => {
    const repeated = fakeProject.service.startRun({ projectId: "regproj", scenarioId: "repeated-probe-failure" });
    const repeatedRun = await waitForTerminal(fakeProject.service, repeated.run.runId, 45000);
    expect(repeatedRun.verdict).toBe("failed");
    const repeatedFindings = fakeProject.service
      .listFindings(repeatedRun.runId, { limit: 50 })
      .findings.filter((f) => f.title.includes("probe.screen"));
    expect(repeatedFindings).toHaveLength(1);
    expect(repeatedFindings[0]!.class).toBe("confirmed");
    expect(repeatedFindings[0]!.confidence).toBe("high");
    expect(repeatedFindings[0]!.validationNote ?? "").toContain("2 times");

    const layout = fakeProject.service.startRun({ projectId: "regproj", scenarioId: "single-layout-failure" });
    const layoutRun = await waitForTerminal(fakeProject.service, layout.run.runId, 45000);
    expect(layoutRun.verdict).toBe("failed");
    const layoutFindings = fakeProject.service.listFindings(layoutRun.runId, { limit: 50 }).findings;
    const layoutFinding = layoutFindings.find((f) => f.title.includes("UI overflow"));
    expect(layoutFinding).toBeTruthy();
    expect(layoutFinding!.class).toBe("confirmed");
    expect(layoutFinding!.confidence).toBe("high");
    expect(layoutFinding!.category).toBe("ux");
  }, 90000);
});

describe("batch replanning", () => {
  it("re-consults the policy after a screen change instead of executing the rest of an old plan", async () => {
    const dir = tempDir("gqa-reg-replan-");
    const service = new PlaytestService({ dataDir: dir });
    const requests: Array<{ messages?: unknown }> = [];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        requests.push({});
        const count = requests.length;
        const decision =
          count === 1
            ? {
                plan: [
                  { action: { kind: "tap", at: { x: 0.5, y: 0.3653 } } },
                  { action: { kind: "tap", at: { x: 0.5, y: 0.411 } } },
                ],
                done: false,
                confidence: 0.9,
              }
            : { plan: [], done: true, confidence: 0.9 };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(decision) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("mock bind failed");
    const manifest = {
      version: 1,
      projectId: "replanproj",
      name: "Replan Project",
      model: {
        provider: "openai-compat",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        model: "mock-vlm",
        allowExternalModel: false,
        timeoutMs: 5000,
        maxRetries: 0,
      },
      presets: [
        {
          id: "explore",
          maxWallMs: 30000,
          maxActions: 5,
          maxModelCalls: 4,
          maxArtifactBytes: 25000000,
          maxIdleMs: 15000,
        },
      ],
      targets: [
        {
          id: "dom-menu",
          type: "static-dir",
          dir: path.join(process.cwd(), "fixtures", "dom-menu-game"),
          entry: "index.html",
        },
      ],
      scenarios: [
        {
          id: "replan-explore",
          targetId: "dom-menu",
          mode: "explore",
          profile: "desktop",
          preset: "explore",
          goal: "Start the game from the menu and reach level 1",
          terminalPostcondition: { type: "probe", path: "screen", op: "eq", value: "level1" },
        },
      ],
    };
    const manifestPath = path.join(dir, "replan-manifest.yaml");
    fs.writeFileSync(manifestPath, YAML.stringify(manifest));
    service.registerProject(manifestPath);
    const worker = startTestWorker(dir);
    cleanups.push(async () => {
      await worker.stop();
      service.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeDir(dir);
    });

    const started = service.startRun({ projectId: "replanproj", scenarioId: "replan-explore" });
    const run = await waitForTerminal(service, started.run.runId, 60000);
    expect(run.state).toBe("completed");
    expect(run.stopReason).toBe("goal_completed");
    expect(run.verdict).toBe("passed");
    expect(run.actionsCount).toBe(1);
    expect(requests.length).toBe(2);
    const events = readTimelineEvents(path.join(dir, "runs", run.runId, "timeline.jsonl.gz"));
    const intents = events.filter((e) => e.type === "action.intent");
    expect(intents).toHaveLength(1);
  }, 90000);
});
