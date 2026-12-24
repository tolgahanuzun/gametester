import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import { writeAnalysisCache, type AnalysisCacheEntry } from "../../src/security/analysis-cache.js";
import { SecretStore } from "../../src/security/secret-store.js";
import type { WorkerHandle } from "../../src/runner/worker.js";
import {
  removeDir,
  startTestWorker,
  tempDir,
  waitForTerminal,
} from "../helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];
const originalBin = process.env.GAMETESTER_OMP_BIN;
const originalArgs = process.env.GAMETESTER_OMP_ARGS;

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  if (originalBin === undefined) delete process.env.GAMETESTER_OMP_BIN;
  else process.env.GAMETESTER_OMP_BIN = originalBin;
  if (originalArgs === undefined) delete process.env.GAMETESTER_OMP_ARGS;
  else process.env.GAMETESTER_OMP_ARGS = originalArgs;
});

function writeSite(dir: string): string {
  const site = path.join(dir, "site");
  fs.mkdirSync(site, { recursive: true });
  fs.writeFileSync(
    path.join(site, "index.html"),
    `<!doctype html><html><body><button id="b" style="position:fixed;left:10px;top:10px;width:120px;height:60px">Start</button>
<script>window.__GAME_QA_PROBE__={screen:"menu",hint:{kind:"wait",durationMs:50}};</script></body></html>`,
    "utf-8",
  );
  return site;
}

async function startMockModel(label: string): Promise<{ url: string; requests: () => number; bodies: () => string[]; auth: () => string[]; close: () => Promise<void> }> {
  let count = 0;
  const bodies: string[] = [];
  const auth: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf-8"));
      auth.push(typeof req.headers.authorization === "string" ? req.headers.authorization : "");
      count++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ plan: [], done: true, confidence: 0.9 }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error(`${label} bind failed`);
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    requests: () => count,
    bodies: () => bodies,
    auth: () => auth,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeManifest(dir: string, site: string, model: Record<string, unknown> | undefined, preset: Record<string, unknown> = {}): string {
  const manifestPath = path.join(dir, "manifest.yaml");
  fs.writeFileSync(manifestPath, YAML.stringify({
    version: 1,
    projectId: "frozen-proj",
    name: "Frozen Config Project",
    ...(model ? { model } : {}),
    presets: [{
      id: "explore",
      maxWallMs: 15000,
      maxActions: 5,
      maxModelCalls: 2,
      maxArtifactBytes: 10_000_000,
      maxIdleMs: 5000,
      ...preset,
    }],
    targets: [{ id: "site", type: "static-dir", dir: site, entry: "index.html" }],
    scenarios: [{
      id: "explore-site",
      targetId: "site",
      mode: "explore",
      profile: "desktop",
      preset: "explore",
      goal: "Reach level 2",
      observationMode: "fixture",
    }],
  }), "utf-8");
  return manifestPath;
}

function writeStudio(dir: string, config: Record<string, unknown>): void {
  fs.writeFileSync(path.join(dir, "agent-config.json"), JSON.stringify(config), "utf-8");
}

function editStudio(dir: string, mutate: (config: Record<string, unknown>) => void): void {
  const file = path.join(dir, "agent-config.json");
  const config = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
  mutate(config);
  fs.writeFileSync(file, JSON.stringify(config), "utf-8");
}

function studioWithConnections(aUrl: string, bUrl: string): Record<string, unknown> {
  return {
    language: "en",
    provider: "openai-compat",
    baseUrl: aUrl,
    model: "model-A",
    allowExternalModel: true,
    connections: [
      { id: "c1", name: "C1", baseUrl: aUrl, allowExternalModel: true, apiKey: "auth-key-A" },
      { id: "c2", name: "C2", baseUrl: bUrl, allowExternalModel: true, apiKey: "auth-key-B" },
    ],
    modelProfiles: [
      { id: "p1", name: "P1", provider: "openai-compat", connectionId: "c1", model: "model-A", analysisEngine: "api", language: "en" },
      { id: "p2", name: "P2", provider: "openai-compat", connectionId: "c2", model: "model-B", analysisEngine: "api", language: "en" },
    ],
    activeProfileId: "p1",
    activeConnectionId: "c1",
  };
}

describe("frozen effective model configuration", () => {
  it("Queue A -> Studio changed to B -> A executes with A's provider/model/pricing; snapshot has no raw secret", async () => {
    const dir = tempDir("gqa-frozen-ab-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("A");
    const modelB = await startMockModel("B");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelA.url,
      model: "model-A",
      inputPrice: 1,
      outputPrice: 2,
      cacheReadPrice: 0.5,
    });
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    // Queue before any worker is running.
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    const frozenSnapshot = service.store.getRunSnapshot(queued.run.runId);
    expect(frozenSnapshot?.modelConfig).toMatchObject({
      provider: "openai-compat",
      model: "model-A",
      baseUrl: modelA.url,
      source: "studio",
      inputPrice: 1,
      outputPrice: 2,
    });

    // Mutate Studio to B before execution.
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelB.url,
      model: "model-B",
      inputPrice: 100,
      outputPrice: 200,
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(modelA.requests()).toBe(1);
    expect(modelB.requests()).toBe(0);
    const metrics = JSON.parse(fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8")) as {
      modelConfig: { provider: string; model: string; source: string };
      modelTokens: { prompt: number; completion: number; costUsd: number | null; costKind: string };
    };
    expect(metrics.modelConfig).toMatchObject({ provider: "openai-compat", model: "model-A", source: "studio" });
    // Cost uses frozen A pricing (10*1 + 5*2)/1e6 = 0.00002, not B's 100/200.
    expect(metrics.modelTokens.costUsd).toBeCloseTo(0.00002, 10);
    expect(metrics.modelTokens.costKind).toBe("estimate");
    const snapshotJson = service.store.getRunSnapshotJson(run.runId) ?? "";
    expect(snapshotJson).toContain("model-A");
    expect(Object.keys(frozenSnapshot?.modelConfig ?? {})).not.toContain("apiKey");
    expect(snapshotJson).not.toContain("Bearer");
  }, 60000);

  it("explicit manifest fake selection never switches to a paid Studio provider", async () => {
    const dir = tempDir("gqa-frozen-fake-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const paid = await startMockModel("paid");
    cleanups.push(() => paid.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: paid.url,
      model: "paid-model",
      inputPrice: 10,
      outputPrice: 20,
    });
    const manifest = writeManifest(
      dir,
      site,
      { provider: "fake", allowExternalModel: false },
      { maxModelCalls: 1, maxActions: 1 },
    );
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const started = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    const run = await waitForTerminal(service, started.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(paid.requests()).toBe(0);
    const metrics = JSON.parse(fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8")) as {
      modelProvider: string;
      modelConfig: { provider: string; source: string };
    };
    expect(metrics.modelProvider).toContain("fake");
    expect(metrics.modelConfig).toMatchObject({ provider: "fake", source: "manifest" });
  }, 60000);

  it("missing frozen credential fails explicitly with zero external requests and no raw secret in artifacts", async () => {
    const dir = tempDir("gqa-frozen-cred-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const paid = await startMockModel("cred");
    cleanups.push(() => paid.close());
    const secret = "SUPER_SECRET_TOKEN_123456789";
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: paid.url,
      model: "vision",
      apiKey: secret,
    });
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    // loadAgentConfig migrated the legacy plaintext key into secrets.json; remove it before execution.
    fs.rmSync(path.join(dir, "secrets.json"), { force: true });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("failed");
    expect(run.stopReason).toBe("harness_error");
    expect(run.errorMessage).toContain("credential_missing");
    expect(paid.requests()).toBe(0);
    const snapshotJson = service.store.getRunSnapshotJson(run.runId) ?? "";
    expect(snapshotJson).not.toContain(secret);
    const runDir = path.join(dir, "runs", run.runId);
    for (const file of ["report.md", "manifest.json", "metrics.json"]) {
      const filePath = path.join(runDir, file);
      if (fs.existsSync(filePath)) expect(fs.readFileSync(filePath, "utf-8")).not.toContain(secret);
    }
  }, 60000);

  it("explicit OMP selection stays OMP even when Studio is configured for a paid direct API", async () => {
    const dir = tempDir("gqa-frozen-omp-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const paid = await startMockModel("paid2");
    cleanups.push(() => paid.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: paid.url,
      model: "paid-model",
    });
    const marker = path.join(dir, "omp-invoked.txt");
    const script = path.join(dir, "mock-omp.mjs");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      let count = 0;
      function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
      send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });
      rl.on("line", (line) => {
        const cmd = JSON.parse(line);
        if (cmd.type === "prompt") {
          count++;
          fs.appendFileSync(${JSON.stringify(marker)}, "prompt\\n");
          send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
          setTimeout(() => {
            const decision = { plan: [], done: true, confidence: 0.9 };
            send({ id: cmd.id, type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(decision) }] } });
            send({ type: "prompt_result", id: cmd.id, agentInvoked: true, status: "completed", sessionSettled: true });
            send({ type: "session_settled" });
          }, 10);
        } else if (cmd.type) {
          send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
        }
      });
    `, "utf-8");
    process.env.GAMETESTER_OMP_BIN = process.execPath;
    process.env.GAMETESTER_OMP_ARGS = JSON.stringify([script]);
    const manifest = writeManifest(dir, site, { provider: "omp", timeoutMs: 5000 });
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const started = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    const run = await waitForTerminal(service, started.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(paid.requests()).toBe(0);
    expect(fs.readFileSync(marker, "utf-8")).toContain("prompt");
    const metrics = JSON.parse(fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8")) as {
      modelConfig: { provider: string; source: string };
      modelProvider: string;
    };
    expect(metrics.modelConfig).toMatchObject({ provider: "omp", source: "manifest" });
    expect(metrics.modelProvider).toBe("omp");
  }, 60000);

  it("resume preserves frozen model lineage and cumulative budget consumption", async () => {
    const dir = tempDir("gqa-frozen-resume-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("A2");
    const modelB = await startMockModel("B2");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelA.url,
      model: "model-resume-A",
    });
    const manifest = writeManifest(dir, site, undefined, { maxModelCalls: 1, maxActions: 1 });
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const first = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    const firstRun = await waitForTerminal(service, first.run.runId, 45000);
    expect(firstRun.state).toBe("completed");
    expect(modelA.requests()).toBe(1);

    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelB.url,
      model: "model-resume-B",
    });
    const resumed = service.startRun({
      projectId: "frozen-proj",
      scenarioId: "explore-site",
      resumeFromRunId: firstRun.runId,
    });
    expect(service.store.getRunSnapshot(resumed.run.runId)?.modelConfig).toMatchObject({
      model: "model-resume-A",
      baseUrl: modelA.url,
    });
    const resumedRun = await waitForTerminal(service, resumed.run.runId, 45000);
    expect(resumedRun.state).toBe("completed");
    expect(resumedRun.stopReason).toBe("budget_limit");
    expect(resumedRun.verdict).toBe("partial");
    // Cumulative decisions reached maxModelCalls=1 from the lineage -> zero new model requests.
    expect(modelA.requests()).toBe(1);
    expect(modelB.requests()).toBe(0);
  }, 60000);

  it("freezes the analysis cache identity at enqueue and ignores a mutated cache entry", async () => {
    const dir = tempDir("gqa-frozen-analysis-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const mock = await startMockModel("analysis");
    cleanups.push(() => mock.close());
    writeStudio(dir, { language: "en", provider: "openai-compat", baseUrl: mock.url, model: "vision" });
    const manifest = writeManifest(dir, site, undefined);
    const key1 = "a".repeat(64);
    const key2 = "b".repeat(64);
    const makeEntry = (key: string): AnalysisCacheEntry => ({
      version: 1,
      key,
      identity: {
        version: 1,
        projectId: "frozen-proj",
        targetType: "static-dir",
        targetIdentity: `static-dir:${site}`,
        contentDigest: "digest",
        analyzer: "api",
        provider: "openai-compat",
        model: "vision",
        endpointOrigin: mock.url.replace(/\/v1$/, ""),
        configHash: "c".repeat(64),
        language: "en",
        promptRevision: "p",
        schemaRevision: "s",
        externalTransferConsent: false,
      },
      savedAt: new Date().toISOString(),
      expiresAt: null,
      result: {
        engine: "api",
        ok: true,
        language: "en",
        screenshotDataUrl: "data:image/jpeg;base64,AAAA",
        analysis: {
          genre: "puzzle",
          summary: "SECRET_FROZEN_ANALYSIS_SUMMARY",
          controls: ["tap"],
          proposals: [],
        },
      },
    });
    writeAnalysisCache(dir, "frozen-proj", makeEntry(key1));
    const sourceManifestPath = path.join(dir, "manifest.yaml");
    const sourceManifest = YAML.parse(fs.readFileSync(sourceManifestPath, "utf-8")) as {
      scenarios: Array<Record<string, unknown>>;
    };
    sourceManifest.scenarios[0]!["observationMode"] = "assisted-readonly";
    fs.writeFileSync(sourceManifestPath, YAML.stringify(sourceManifest), "utf-8");
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(sourceManifestPath);
    const matched = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    expect(service.store.getRunSnapshot(matched.run.runId)?.analysisCacheKey).toBe(key1);
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const matchedRun = await waitForTerminal(service, matched.run.runId, 45000);
    expect(matchedRun.state).toBe("completed");
    expect(mock.bodies()[0]).toContain("SECRET_FROZEN_ANALYSIS_SUMMARY");

    // Queue with cache key1, then mutate cache to key2 before execution: the queued run must not receive the mutated analysis.
    writeAnalysisCache(dir, "frozen-proj", makeEntry(key1));
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    expect(service.store.getRunSnapshot(queued.run.runId)?.analysisCacheKey).toBe(key1);
    writeAnalysisCache(dir, "frozen-proj", makeEntry(key2));
    const queuedRun = await waitForTerminal(service, queued.run.runId, 45000);
    expect(queuedRun.state).toBe("completed");
    const secondBody = mock.bodies()[1] ?? "";
    expect(secondBody).not.toContain("SECRET_FROZEN_ANALYSIS_SUMMARY");
  }, 60000);

  it("Studio connection endpoint/key changed after enqueue fails closed with zero requests and no secret in snapshot", async () => {
    const dir = tempDir("gqa-frozen-conn-change-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("connA");
    const modelB = await startMockModel("connB");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, studioWithConnections(modelA.url, modelB.url));
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    const frozenSnapshot = service.store.getRunSnapshot(queued.run.runId);
    expect(frozenSnapshot?.modelConfig).toMatchObject({
      provider: "openai-compat",
      model: "model-A",
      baseUrl: modelA.url,
      secretRef: "conn:c1",
      connectionId: "c1",
      source: "studio",
    });
    expect(frozenSnapshot?.modelConfig?.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);

    // Same connection id now points at endpoint B with a different key.
    editStudio(dir, (config) => {
      const connections = config["connections"] as Array<Record<string, unknown>>;
      connections[0]!["baseUrl"] = modelB.url;
      connections[0]!["apiKey"] = "auth-key-B-rotated";
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("failed");
    expect(run.stopReason).toBe("harness_error");
    expect(run.errorMessage).toMatch(/credential_changed|connection_changed/);
    expect(modelA.requests()).toBe(0);
    expect(modelB.requests()).toBe(0);
    const snapshotJson = service.store.getRunSnapshotJson(run.runId) ?? "";
    for (const forbidden of ["auth-key-A", "auth-key-B-rotated", "Bearer"]) {
      expect(snapshotJson).not.toContain(forbidden);
    }
    expect(frozenSnapshot?.modelConfig).toMatchObject({ baseUrl: modelA.url, model: "model-A" });
  }, 60000);

  it("Studio connection consent revoked after enqueue fails closed with consent_revoked and zero requests", async () => {
    const dir = tempDir("gqa-frozen-consent-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("consentA");
    const modelB = await startMockModel("consentB");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, studioWithConnections(modelA.url, modelB.url));
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    editStudio(dir, (config) => {
      const connections = config["connections"] as Array<Record<string, unknown>>;
      connections[0]!["allowExternalModel"] = false;
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("failed");
    expect(run.stopReason).toBe("harness_error");
    expect(run.errorMessage).toContain("consent_revoked");
    expect(modelA.requests()).toBe(0);
    expect(modelB.requests()).toBe(0);
    const snapshotJson = service.store.getRunSnapshotJson(run.runId) ?? "";
    expect(snapshotJson).not.toContain("auth-key-A");
    expect(snapshotJson).not.toContain("Bearer");
  }, 60000);

  it("rotating a Studio secret under the same secretRef fails closed with credential_changed and zero requests", async () => {
    const dir = tempDir("gqa-frozen-rotate-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const paid = await startMockModel("rotate");
    cleanups.push(() => paid.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: paid.url,
      model: "vision",
      apiKey: "rotation-secret-one",
    });
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    new SecretStore(dir).set("default", "rotation-secret-two");
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("failed");
    expect(run.stopReason).toBe("harness_error");
    expect(run.errorMessage).toContain("credential_changed");
    expect(paid.requests()).toBe(0);
    const snapshotJson = service.store.getRunSnapshotJson(run.runId) ?? "";
    expect(snapshotJson).not.toContain("rotation-secret-one");
    expect(snapshotJson).not.toContain("rotation-secret-two");
  }, 60000);

  it("deleting the Studio secret file after enqueue fails closed with credential_missing and zero requests", async () => {
    const dir = tempDir("gqa-frozen-delete-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const paid = await startMockModel("delete");
    cleanups.push(() => paid.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: paid.url,
      model: "vision",
      apiKey: "deletion-secret-value",
    });
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    fs.rmSync(path.join(dir, "secrets.json"), { force: true });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("failed");
    expect(run.stopReason).toBe("harness_error");
    expect(run.errorMessage).toContain("credential_missing");
    expect(paid.requests()).toBe(0);
  }, 60000);

  it("active profile switch after enqueue still executes with the frozen connection endpoint and credential", async () => {
    const dir = tempDir("gqa-frozen-profile-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("profileA");
    const modelB = await startMockModel("profileB");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, studioWithConnections(modelA.url, modelB.url));
    const manifest = writeManifest(dir, site, undefined);
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    expect(service.store.getRunSnapshot(queued.run.runId)?.modelConfig).toMatchObject({
      baseUrl: modelA.url,
      model: "model-A",
      connectionId: "c1",
      profileId: "p1",
    });
    // Switching the active profile/connection must not affect the queued run.
    editStudio(dir, (config) => {
      config["activeProfileId"] = "p2";
      config["activeConnectionId"] = "c2";
      config["baseUrl"] = modelB.url;
      config["model"] = "model-B";
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(modelA.requests()).toBe(1);
    expect(modelB.requests()).toBe(0);
    expect(modelA.auth()[0]).toBe("Bearer auth-key-A");
    const snapshotJson = service.store.getRunSnapshotJson(run.runId) ?? "";
    expect(snapshotJson).not.toContain("auth-key-A");
    expect(snapshotJson).not.toContain("auth-key-B");
    expect(snapshotJson).not.toContain("Bearer");
  }, 60000);

  it("manifest apiKeyEnv credential rotation and removal after enqueue fail closed with zero requests", async () => {
    const envName = "GAMETESTER_E2E_FROZEN_ENV_KEY";
    const prior = process.env[envName];
    try {
      process.env[envName] = "env-frozen-key-one";
      const dir = tempDir("gqa-frozen-env-");
      cleanups.push(() => removeDir(dir));
      const site = writeSite(dir);
      const paid = await startMockModel("env");
      cleanups.push(() => paid.close());
      const manifest = writeManifest(dir, site, {
        provider: "openai-compat",
        baseUrl: paid.url,
        model: "env-model",
        apiKeyEnv: envName,
        allowExternalModel: false,
      });
      const service = new PlaytestService({ dataDir: dir });
      cleanups.push(() => service.close());
      service.registerProject(manifest);
      const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
      const snapshot = service.store.getRunSnapshot(queued.run.runId);
      expect(snapshot?.modelConfig).toMatchObject({ apiKeyEnv: envName, source: "manifest" });
      expect(snapshot?.modelConfig?.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(service.store.getRunSnapshotJson(queued.run.runId) ?? "").not.toContain("env-frozen-key-one");

      process.env[envName] = "env-frozen-key-two";
      const worker = startTestWorker(dir);
      cleanups.push(() => worker.stop());
      const rotated = await waitForTerminal(service, queued.run.runId, 45000);
      expect(rotated.state).toBe("failed");
      expect(rotated.stopReason).toBe("harness_error");
      expect(rotated.errorMessage).toContain("credential_changed");
      expect(paid.requests()).toBe(0);

      process.env[envName] = "env-frozen-key-one";
      const missingDir = tempDir("gqa-frozen-env-missing-");
      cleanups.push(() => removeDir(missingDir));
      const missingSite = writeSite(missingDir);
      const manifest2 = writeManifest(missingDir, missingSite, {
        provider: "openai-compat",
        baseUrl: paid.url,
        model: "env-model",
        apiKeyEnv: envName,
        allowExternalModel: false,
      });
      const service2 = new PlaytestService({ dataDir: missingDir });
      cleanups.push(() => service2.close());
      service2.registerProject(manifest2);
      const queued2 = service2.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
      delete process.env[envName];
      const worker2 = startTestWorker(missingDir);
      cleanups.push(() => worker2.stop());
      const missing = await waitForTerminal(service2, queued2.run.runId, 45000);
      expect(missing.state).toBe("failed");
      expect(missing.stopReason).toBe("harness_error");
      expect(missing.errorMessage).toContain("credential_missing");
      expect(paid.requests()).toBe(0);
    } finally {
      if (prior === undefined) delete process.env[envName];
      else process.env[envName] = prior;
    }
  }, 90000);

  it("explicit third model does not inherit Studio prices and reports unknown cost", async () => {
    const dir = tempDir("gqa-frozen-pricing-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const studioModel = await startMockModel("studio-price");
    const explicitModel = await startMockModel("explicit-price");
    cleanups.push(() => studioModel.close(), () => explicitModel.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: studioModel.url,
      model: "model-A",
      allowExternalModel: true,
      contextSize: 8192,
      inputPrice: 10,
      outputPrice: 20,
      cacheReadPrice: 5,
    });
    const manifest = writeManifest(
      dir,
      site,
      {
        provider: "openai-compat",
        baseUrl: explicitModel.url,
        model: "model-third",
        allowExternalModel: false,
      },
      { maxModelCalls: 1, maxActions: 1 },
    );
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    expect(service.store.getRunSnapshot(queued.run.runId)?.modelConfig).toMatchObject({
      provider: "openai-compat",
      model: "model-third",
      baseUrl: explicitModel.url,
      contextSize: null,
      inputPrice: null,
      outputPrice: null,
      cacheReadPrice: null,
      secretRef: null,
      connectionId: null,
      profileId: null,
      externalTransferConsent: false,
      source: "manifest",
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("completed");
    expect(explicitModel.requests()).toBe(1);
    expect(studioModel.requests()).toBe(0);
    const metrics = JSON.parse(fs.readFileSync(path.join(dir, "runs", run.runId, "metrics.json"), "utf-8")) as {
      modelTokens: { costKind: string; costUsd: number | null };
    };
    expect(metrics.modelTokens.costKind).toBe("unknown");
    expect(metrics.modelTokens.costUsd).toBeNull();
  }, 60000);

  it("explicit OMP with manifest allowExternalModel=false never invokes OMP for a remote Studio OMP endpoint", async () => {
    const dir = tempDir("gqa-frozen-omp-consent-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    writeStudio(dir, {
      language: "en",
      provider: "omp",
      baseUrl: "https://models.example.com/v1",
      model: "omp-model",
      allowExternalModel: true,
      contextSize: 16384,
      inputPrice: 3,
      outputPrice: 4,
    });
    const marker = path.join(dir, "omp-invoked.txt");
    const script = path.join(dir, "mock-omp.mjs");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
      send({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });
      rl.on("line", (line) => {
        const cmd = JSON.parse(line);
        if (cmd.type === "prompt") {
          fs.appendFileSync(${JSON.stringify(marker)}, "prompt\\n");
          send({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
        } else if (cmd.type) {
          send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
        }
      });
    `, "utf-8");
    process.env.GAMETESTER_OMP_BIN = process.execPath;
    process.env.GAMETESTER_OMP_ARGS = JSON.stringify([script]);
    const manifest = writeManifest(dir, site, {
      provider: "omp",
      baseUrl: "https://models.example.com/v1",
      model: "omp-model",
      allowExternalModel: false,
      timeoutMs: 5000,
    });
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const queued = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    expect(service.store.getRunSnapshot(queued.run.runId)?.modelConfig).toMatchObject({
      provider: "omp",
      baseUrl: "https://models.example.com/v1",
      model: "omp-model",
      allowExternalModel: false,
      externalTransferConsent: false,
      source: "manifest",
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const run = await waitForTerminal(service, queued.run.runId, 45000);
    expect(run.state).toBe("failed");
    expect(run.stopReason).toBe("harness_error");
    expect(run.errorMessage).toContain("external_model_not_allowed");
    expect(fs.existsSync(marker)).toBe(false);
  }, 60000);

  it("resume preserves the credential fingerprint and fails after rotation or deletion", async () => {
    const dir = tempDir("gqa-frozen-resume-cred-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("resume-cred");
    cleanups.push(() => modelA.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelA.url,
      model: "model-resume-cred",
      apiKey: "resume-secret-A",
    });
    const manifest = writeManifest(dir, site, undefined, { maxModelCalls: 2, maxActions: 2 });
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const first = service.startRun({ projectId: "frozen-proj", scenarioId: "explore-site" });
    const firstRun = await waitForTerminal(service, first.run.runId, 45000);
    expect(firstRun.state).toBe("completed");
    expect(modelA.requests()).toBe(1);
    const firstFingerprint = service.store.getRunSnapshot(firstRun.runId)?.modelConfig?.credentialFingerprint;
    expect(firstFingerprint).toMatch(/^[0-9a-f]{64}$/);

    new SecretStore(dir).set("default", "resume-secret-B");
    const rotated = service.startRun({
      projectId: "frozen-proj",
      scenarioId: "explore-site",
      resumeFromRunId: firstRun.runId,
    });
    expect(service.store.getRunSnapshot(rotated.run.runId)?.modelConfig).toMatchObject({
      baseUrl: modelA.url,
      model: "model-resume-cred",
      credentialFingerprint: firstFingerprint,
    });
    const rotatedRun = await waitForTerminal(service, rotated.run.runId, 45000);
    expect(rotatedRun.state).toBe("failed");
    expect(rotatedRun.stopReason).toBe("harness_error");
    expect(rotatedRun.errorMessage).toContain("credential_changed");
    expect(modelA.requests()).toBe(1);

    fs.rmSync(path.join(dir, "secrets.json"), { force: true });
    const deleted = service.startRun({
      projectId: "frozen-proj",
      scenarioId: "explore-site",
      resumeFromRunId: firstRun.runId,
    });
    expect(service.store.getRunSnapshot(deleted.run.runId)?.modelConfig?.credentialFingerprint).toBe(firstFingerprint);
    const deletedRun = await waitForTerminal(service, deleted.run.runId, 45000);
    expect(deletedRun.state).toBe("failed");
    expect(deletedRun.stopReason).toBe("harness_error");
    expect(deletedRun.errorMessage).toContain("credential_missing");
    expect(modelA.requests()).toBe(1);
    const snapshotJson = service.store.getRunSnapshotJson(deletedRun.runId) ?? "";
    expect(snapshotJson).not.toContain("resume-secret-A");
    expect(snapshotJson).not.toContain("resume-secret-B");
  }, 90000);

  it("batch runs queued together share the frozen credential conditions after Studio mutation", async () => {
    const dir = tempDir("gqa-frozen-batch-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("batchA");
    const modelB = await startMockModel("batchB");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelA.url,
      model: "model-batch-A",
      apiKey: "batch-secret-A",
    });
    const manifest = writeManifest(dir, site, undefined, { maxModelCalls: 1, maxActions: 1 });
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const batch = service.startRunBatch({
      projectId: "frozen-proj",
      scenarioId: "explore-site",
      profileIds: ["desktop", "mobile-portrait"],
    });
    expect(batch.runs).toHaveLength(2);
    const fingerprints = batch.runs.map((r) => service.store.getRunSnapshot(r.runId)?.modelConfig?.credentialFingerprint);
    expect(fingerprints[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprints[1]).toBe(fingerprints[0]);
    for (const r of batch.runs) {
      expect(service.store.getRunSnapshot(r.runId)?.modelConfig).toMatchObject({
        baseUrl: modelA.url,
        model: "model-batch-A",
      });
    }
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelB.url,
      model: "model-batch-B",
      apiKey: "batch-secret-B",
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    for (const r of batch.runs) {
      const done = await waitForTerminal(service, r.runId, 60000);
      expect(done.state).toBe("completed");
    }
    expect(modelA.requests()).toBe(2);
    expect(modelB.requests()).toBe(0);
    expect(modelA.auth()).toEqual(["Bearer batch-secret-A", "Bearer batch-secret-A"]);
    for (const r of batch.runs) {
      const snapshotJson = service.store.getRunSnapshotJson(r.runId) ?? "";
      expect(snapshotJson).not.toContain("batch-secret-A");
      expect(snapshotJson).not.toContain("batch-secret-B");
    }
  }, 90000);

  it("failed-only batch rerun preserves frozen model/credential lineage and still fails closed after rotation", async () => {
    const dir = tempDir("gqa-frozen-rerun-");
    cleanups.push(() => removeDir(dir));
    const site = writeSite(dir);
    const modelA = await startMockModel("rerunA");
    const modelB = await startMockModel("rerunB");
    cleanups.push(() => modelA.close(), () => modelB.close());
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelA.url,
      model: "model-rerun-A",
      apiKey: "rerun-secret-A",
    });
    const manifest = writeManifest(dir, site, undefined, { maxModelCalls: 1, maxActions: 1 });
    const service = new PlaytestService({ dataDir: dir });
    cleanups.push(() => service.close());
    service.registerProject(manifest);
    const batch = service.startRunBatch({
      projectId: "frozen-proj",
      scenarioId: "explore-site",
      profileIds: ["desktop"],
    });
    const firstFingerprint = service.store.getRunSnapshot(batch.runs[0]!.runId)?.modelConfig?.credentialFingerprint;
    expect(firstFingerprint).toMatch(/^[0-9a-f]{64}$/);
    writeStudio(dir, {
      language: "en",
      provider: "openai-compat",
      baseUrl: modelB.url,
      model: "model-rerun-B",
      apiKey: "rerun-secret-B",
    });
    const worker = startTestWorker(dir);
    cleanups.push(() => worker.stop());
    const firstRun = await waitForTerminal(service, batch.runs[0]!.runId, 45000);
    expect(firstRun.state).toBe("completed");
    expect(firstRun.verdict).toBe("partial");
    expect(modelA.requests()).toBe(1);
    expect(modelB.requests()).toBe(0);

    const rerun = service.rerunFailedInBatch(batch.batchId);
    expect(rerun.rerunCount).toBe(1);
    const rerunRun = rerun.runs[0]!;
    expect(service.store.getRunSnapshot(rerunRun.runId)?.modelConfig).toMatchObject({
      baseUrl: modelA.url,
      model: "model-rerun-A",
      credentialFingerprint: firstFingerprint,
    });
    const rerunDone = await waitForTerminal(service, rerunRun.runId, 45000);
    expect(rerunDone.state).toBe("completed");
    expect(modelA.requests()).toBe(2);
    expect(modelB.requests()).toBe(0);
    expect(modelA.auth()).toEqual(["Bearer rerun-secret-A", "Bearer rerun-secret-A"]);

    new SecretStore(dir).set("default", "rerun-secret-B");
    const rotatedBatch = service.rerunFailedInBatch(batch.batchId);
    expect(rotatedBatch.rerunCount).toBe(1);
    const rotatedSnapshot = service.store.getRunSnapshot(rotatedBatch.runs[0]!.runId)?.modelConfig;
    expect(rotatedSnapshot).toMatchObject({
      baseUrl: modelA.url,
      model: "model-rerun-A",
      credentialFingerprint: firstFingerprint,
    });
    const rotatedRun = await waitForTerminal(service, rotatedBatch.runs[0]!.runId, 45000);
    expect(rotatedRun.state).toBe("failed");
    expect(rotatedRun.stopReason).toBe("harness_error");
    expect(rotatedRun.errorMessage).toContain("credential_changed");
    expect(modelA.requests()).toBe(2);
    expect(modelB.requests()).toBe(0);
    expect(service.store.getRunSnapshotJson(rotatedRun.runId) ?? "").not.toContain("rerun-secret-B");
  }, 90000);
});
