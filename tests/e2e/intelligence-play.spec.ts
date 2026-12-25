import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Run } from "../../src/contracts/run.js";
import type { MapAdvisory } from "../../src/intelligence/runtime.js";
import { PlaytestService } from "../../src/runner/service.js";
import { computeBuildManifest } from "../../src/target/static-server.js";
import { FIXTURES_DIR, removeDir, startTestWorker, tempDir, waitForCondition, waitForTerminal } from "../helpers.js";

const projectId = "synthetic-learning-corridor";
const winText = "Independently verified: both exits cleared";
const guide = "Drag blocks through a gate of the same color. The red parking alcove can free the corridor.";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

type Reply = Record<string, unknown>;
type Seen = {
  advisory: MapAdvisory | null;
  hasImage: boolean;
  hasPrivateMapIdentifiers: boolean;
};
type MockReply = (input: Seen, turn: number) => Reply;

async function localModel() {
  let reply: MockReply = () => ({ plan: [], done: true, confidence: 0.99 });
  const observations: Seen[] = [];
  const server = http.createServer((req, res) => {
    const buffer: Buffer[] = [];
    req.on("data", (chunk: Buffer) => buffer.push(chunk));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(buffer).toString("utf8")) as {
          messages: Array<{ content: string | Array<{ type: string; text?: string }> }>;
        };
        const text = body.messages.flatMap(({ content }) => typeof content === "string" ? [content]
          : content.flatMap((part) => part.text === undefined ? [] : [part.text])).join("\n");
        const raw = text.match(/(?:^|\n)(\{"mapQuery":.*\})(?:\n|$)/)?.[1];
        const seen: Seen = {
          advisory: raw ? JSON.parse(raw).mapQuery as MapAdvisory : null,
          hasPrivateMapIdentifiers: text.includes("blue-out") || text.includes("red-out"),
          hasImage: body.messages.some(({ content }) => Array.isArray(content) && content.some((part) => part.type === "image_url")),
        };
        observations.push(seen);
        const result = reply(seen, observations.length);
        // Deterministic simulated service latency, not a live model benchmark.
        setTimeout(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify(result) } }],
            usage: { prompt_tokens: 100, completion_tokens: 25 },
          }));
        }, 60);
      } catch (error) {
        res.writeHead(500).end(String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Local test provider failed to bind");
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    observations,
    respondWith(handler: MockReply) {
      observations.length = 0;
      reply = handler;
    },
  };
}

function geometry(mobile: boolean) {
  const column = (original: number) => mobile ? 5 - original : original;
  return { column, blueOutside: mobile ? -1 : 6, redOutside: mobile ? 6 : -1 };
}

function mapForBuild(buildDigest: string) {
  return {
    schemaVersion: "1.0", gameId: projectId, buildDigest, rulesetVersion: "corridor-v1",
    controls: { move: "drag" },
    rules: [{ id: "slide", type: "translation", directions: ["up", "down", "left", "right"], blockedBy: ["board_void", "occupied", "solid"] }],
    visibleDom: {
      boardSelector: "#board", pieceSelector: ".piece", levelSelector: "#level", completeSelector: "#finished",
      palette: { "rgb(20, 89, 210)": "blue", "rgb(190, 33, 50)": "red" }, pieceIdAttribute: "data-piece",
    },
    levels: [false, true].map((mobile) => {
      const { column } = geometry(mobile);
      return {
        id: mobile ? "mirror" : "corridor",
        topology: { kind: "masked_grid", rows: 3, cols: 6, mask: [mobile ? "001000" : "000100", "111111", "000000"] },
        gates: [
          { id: "blue-out", boundaryCells: [[1, column(5)]], outward: mobile ? "left" : "right", accepts: { all: [{ op: "color_eq", value: "blue" }] } },
          { id: "red-out", boundaryCells: [[1, column(0)]], outward: mobile ? "right" : "left", accepts: { all: [{ op: "color_eq", value: "red" }] } },
        ],
        goal: { type: "all_pieces_exited" },
      };
    }),
  };
}

async function setup(fault: "none" | "reject-exit" | "hide-exit" | "obscured" = "none") {
  const root = tempDir("gqa-learning-corridor-");
  cleanup.push(() => removeDir(root));
  const model = await localModel();
  const site = path.join(root, "site");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(site);
  fs.mkdirSync(dataDir);
  const html = fs.readFileSync(path.join(FIXTURES_DIR, "intelligence-corridor", "index.html"), "utf8");
  let fixture = html;
  if (fault === "reject-exit") fixture = fixture.replace('data-reject-exit="false"', 'data-reject-exit="true"');
  if (fault === "hide-exit") fixture = fixture.replace('data-hide-piece="false"', 'data-hide-piece="true"');
  if (fault === "obscured") fixture = fixture.replace('data-obscure-board="false"', 'data-obscure-board="true"');
  fs.writeFileSync(path.join(site, "index.html"), fixture);
  const manifest = path.join(root, "qa.yaml");
  fs.writeFileSync(manifest, JSON.stringify({
    version: 1, projectId, name: "Synthetic Learning Corridor", gameGuide: guide,
    targets: [{ id: "game", type: "static-dir", dir: site }],
    scenarios: [{
      id: "clear-corridor", targetId: "game", mode: "explore", profile: "desktop",
      preset: "learn", goal: "Clear both colored exits", observationMode: "assisted-readonly",
      terminalPostcondition: { type: "textVisible", text: winText },
    }, {
      id: "clear-blind", targetId: "game", mode: "explore", profile: "desktop",
      preset: "learn", goal: "Clear both colored exits", observationMode: "visual-only",
      terminalPostcondition: { type: "textVisible", text: winText },
    }],
    presets: [{ id: "learn", maxWallMs: 900_000, maxActions: 120, maxModelCalls: 60, maxModelAttempts: 60 }],
  }));
  fs.writeFileSync(path.join(dataDir, "agent-config.json"), JSON.stringify({
    language: "en", provider: "openai-compat", baseUrl: model.url, model: "deterministic-local-corridor",
    allowExternalModel: false,
  }));
  const service = new PlaytestService({ dataDir });
  cleanup.push(() => service.close());
  service.registerProject(manifest);
  const worker = startTestWorker(dataDir);
  cleanup.push(() => worker.stop());
  return {
    model, service,
    installMap() { return service.importGameMap(projectId, "clear-corridor", mapForBuild(computeBuildManifest(site).digest)); },
  };
}

function scriptForPlainBrowser(mobile: boolean): MockReply {
  const { column, blueOutside, redOutside } = geometry(mobile);
  // A realistic one-action fallback: try the visible blue gate first, then free
  // the corridor and take the legal route. These fixture replies are not AI.
  const point = (r: number, c: number) => ({ x: 0.14 + (c + 0.5) * 0.12, y: 0.32 + (r + 0.5) * 0.1 });
  const drag = (r: number, c: number, tr: number, tc: number) => ({
    // Same input timing for each displacement in both paths.
    action: { kind: "drag", from: point(r, c), to: point(tr, tc),
      durationMs: Math.min(700, 260 + (Math.abs(tr - r) + Math.abs(tc - c)) * 55) },
  });
  const steps = [drag(1, column(1), 1, blueOutside), drag(1, column(3), 0, column(3)),
    drag(1, column(1), 1, blueOutside), drag(0, column(3), 1, column(3)), drag(1, column(3), 1, redOutside)];
  return (_, turn) => ({ plan: turn <= steps.length ? [steps[turn - 1]] : [], done: turn > steps.length, confidence: 0.99 });
}

const selectMapCandidate: MockReply = (seen) => {
  const first = seen.advisory?.candidates[0];
  return { plan: [], ...(first ? { mapCandidateId: first.id } : {}), done: !first, confidence: 0.99 };
};

const start = (service: PlaytestService, mobile: boolean, intelligence: boolean) => service.startRun({
  projectId, scenarioId: "clear-corridor", profileId: mobile ? "mobile-portrait" : "desktop",
  durationMinutes: 15, ...(intelligence ? { intelligence: { mode: "assist", learn: true } } : {}),
}).run;

function metrics(service: PlaytestService, run: Run) {
  return JSON.parse(fs.readFileSync(path.join(service.runDir(run.runId), "metrics.json"), "utf8"));
}
function mapGuards(service: PlaytestService, run: Run) {
  return service.getTimeline(run.runId).flatMap((event) => event.type === "action.result" && event.mapGuard ? [event.mapGuard] : []);
}

describe("Learning Engine with real Chromium and a deterministic local model fixture", () => {
  it("uses ordinary play when no map exists; validates both layouts and reuses evidence from a completed run", async () => {
    const { model, service, installMap } = await setup();
    const baseline: Run[] = [];
    for (const mobile of [false, true]) {
      model.respondWith(scriptForPlainBrowser(mobile));
      const launched = start(service, mobile, true);
      expect(service.store.getRunSnapshot(launched.runId)).toMatchObject({ preset: { maxWallMs: 900_000 } });
      expect(service.store.getRunSnapshot(launched.runId)?.intelligence).toBeUndefined();
      const run = await waitForTerminal(service, launched.runId, 30_000);
      expect(run).toMatchObject({ state: "completed", goalVerification: "verified_pass", actionsCount: 5, modelCallsCount: 6 });
      expect(model.observations.every((entry) => entry.advisory === null && entry.hasImage)).toBe(true);
      expect(service.getLearningReport(run.runId)).toBeNull();
      baseline.push(run);
    }

    const installed = installMap();
    const mapped: Run[] = [];
    let learnedRevision: number | null = null;
    for (const mobile of [false, true]) {
      let activeRunId = "";
      const activeQueries: Array<MapAdvisory | null> = [];
      model.respondWith((seen, turn) => {
        if (seen.advisory) activeQueries.push(service.queryRunMap(activeRunId, seen.advisory.observationId));
        return selectMapCandidate(seen, turn);
      });
      const launched = start(service, mobile, true);
      activeRunId = launched.runId;
      const snapshot = service.store.getRunSnapshot(launched.runId)?.intelligence;
      expect(snapshot).toMatchObject({ mapVersion: installed.mapVersion, knowledge: { revision: learnedRevision ?? 0 } });
      const run = await waitForTerminal(service, launched.runId, 30_000);
      expect(run).toMatchObject({ state: "completed", goalVerification: "verified_pass", actionsCount: 4, modelCallsCount: 1 });
      const initial = model.observations[0]?.advisory;
      expect(initial?.candidates[0]?.actions.map((action) => [action.kind, action.pieceId])).toEqual([
        ["slide", "red"], ["exit", "blue"], ["slide", "red"], ["exit", "red"],
      ]);
      expect(initial?.lessons.some((lesson) => lesson.includes("red blocker"))).toBe(mobile);
      expect(activeQueries).toHaveLength(1);
      expect(activeQueries[0]).toMatchObject({ observationId: initial?.observationId, candidates: initial?.candidates });
      expect(initial && service.queryRunMap(run.runId, initial.observationId)).toBeNull();
      expect(mapGuards(service, run)).toEqual(["passed", "passed", "passed", "passed"]);
      expect(metrics(service, run)).toMatchObject({ intelligence: { mappedActions: 4, verifiedTransitions: 4, guardMisses: 0, learningError: false } });

      await waitForCondition(() => service.getLearningReport(run.runId)?.status === "completed", 7_500, "offline learning report");
      const report = service.getLearningReport(run.runId);
      expect(report).toMatchObject({ status: "completed", observedRecords: 4, verifiedLessons: expect.any(Number),
        terminal: { inputRevision: learnedRevision ?? 0 } });
      expect(report?.verifiedLessons).toBeGreaterThan(0);
      expect(report?.publishedRevision).toBeGreaterThan(learnedRevision ?? 0);
      learnedRevision = report!.publishedRevision;
      expect(service.getGameMap(projectId, "clear-corridor")?.revision).toBe(learnedRevision);
      mapped.push(run);
    }

    console.info("[intelligence-browser] deterministic local mock; fixture measurements, not provider latency", JSON.stringify({
      baseline: baseline.map((r) => ({ calls: r.modelCallsCount, actions: r.actionsCount, wallMs: r.elapsedWallMs })),
      mapped: mapped.map((r) => ({ calls: r.modelCallsCount, actions: r.actionsCount, wallMs: r.elapsedWallMs })),
    }));
  }, 90_000);

  it("stops a mapped chain at an observed divergence and refuses false completion", async () => {
    const { model, service, installMap } = await setup("reject-exit");
    installMap();
    model.respondWith(selectMapCandidate);
    const run = await waitForTerminal(service, start(service, false, true).runId, 30_000);
    expect(run.goalVerification).not.toBe("verified_pass");
    expect(run.verdict).not.toBe("passed");
    expect(mapGuards(service, run)).toEqual(["passed", "failed"]);
    expect(metrics(service, run)).toMatchObject({ intelligence: { mappedActions: 2, verifiedTransitions: 1, guardMisses: 1 } });
    await waitForCondition(() => service.getLearningReport(run.runId)?.status === "completed", 7_500, "divergence learning report");
    expect(service.getLearningReport(run.runId)?.verifiedLessons).toBe(0);
  }, 45_000);
  it("does not mistake a retained but hidden piece for an observed exit", async () => {
    const { model, service, installMap } = await setup("hide-exit");
    installMap();
    model.respondWith(selectMapCandidate);
    const run = await waitForTerminal(service, start(service, false, true).runId, 30_000);
    expect(run.goalVerification).not.toBe("verified_pass");
    expect(mapGuards(service, run)).toEqual(["passed", "failed"]);
    expect(metrics(service, run)).toMatchObject({ intelligence: { mappedActions: 2, verifiedTransitions: 1, guardMisses: 1 } });
    await waitForCondition(() => service.getLearningReport(run.runId)?.status === "completed", 7_500, "hidden-piece learning report");
    expect(service.getLearningReport(run.runId)?.verifiedLessons).toBe(0);
  }, 45_000);

  it("does not steer through a visible overlay or expose private map hints to black-box scenarios", async () => {
    const { model, service, installMap } = await setup("obscured");
    installMap();
    model.respondWith(selectMapCandidate);
    const hidden = await waitForTerminal(service, start(service, false, true).runId, 30_000);
    expect(hidden.goalVerification).not.toBe("verified_pass");
    expect(hidden.actionsCount).toBe(0);
    expect(model.observations[0]).toMatchObject({
      advisory: null, hasImage: true, hasPrivateMapIdentifiers: false,
    });
    expect(metrics(service, hidden)).toMatchObject({ intelligence: { mapLookups: 0, mappedActions: 0, visualFallbacks: 1 } });

    model.respondWith(selectMapCandidate);
    const started = service.startRun({
      projectId, scenarioId: "clear-blind", durationMinutes: 15, intelligence: { mode: "assist" },
    }).run;
    expect(service.store.getRunSnapshot(started.runId)?.intelligence).toBeUndefined();
    const blind = await waitForTerminal(service, started.runId, 30_000);
    expect(blind.goalVerification).not.toBe("verified_pass");
    expect(model.observations).toEqual([{ advisory: null, hasImage: true, hasPrivateMapIdentifiers: false }]);
  }, 60_000);
});
