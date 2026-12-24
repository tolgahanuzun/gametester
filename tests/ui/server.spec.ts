import { ChromiumDriver } from "../../src/drivers/chromium/chromium-driver.js";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { ZipArchive } from "archiver";
import YAML from "yaml";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import { startUiServer, type UiServerHandle } from "../../src/ui/server.js";
import { writeFileAtomic } from "../../src/util/atomic-file.js";
import {
  registerSample,
  removeDir,
  runCli,
  spawnCli,
  tempDir,
  waitForCondition,
} from "../helpers.js";

let dataDir: string;
let service: PlaytestService;
let server: UiServerHandle;

beforeEach(async () => {
  dataDir = tempDir("gqa-ui-");
  service = new PlaytestService({ dataDir });
  registerSample(service);
  server = await startUiServer({ service, port: 0, pollMs: 100 });
});

afterEach(async () => {
  await server.close().catch(() => {});
  service.close();
  removeDir(dataDir);
});

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  port: number,
  rawPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<RawResponse> {
  const { promise, resolve, reject } = Promise.withResolvers<RawResponse>();
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path: rawPath,
      method: options.method ?? "GET",
      headers: options.headers,
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    },
  );
  req.on("error", reject);
  if (options.body !== undefined) req.write(options.body);
  req.end();
  return promise;
}

describe("game ZIP routes", () => {
  const upload = (body: Buffer, type = "application/zip", headers = {}) =>
    rawRequest(server.port, "/api/projects/upload-zip", {
      method: "POST", headers: { "Content-Type": type, ...headers }, body,
    });

  async function makeZip(...names: string[]) {
    const archive = new ZipArchive({ zlib: { level: 0 } });
    const output = new PassThrough();
    const result = buffer(output);
    archive.pipe(output);
    for (const name of names) archive.file("fixtures/keyboard-arcade/index.html", { name });
    await archive.finalize();
    return result;
  }

  it("POST /api/projects/upload-zip sorts nested launch pages and ignores Mac metadata", async () => {
    const response = await upload(await makeZip("game/index.html", "a.htm", "index.html",
      "more/help.HTML", "__MACOSX/index.html"), "application/octet-stream");
    expect(response.status).toBe(200);
    const { uploadId, dir, htmlFiles } = JSON.parse(response.body.toString());
    expect(dir).toBe(path.join(dataDir, "uploads", uploadId));
    expect(htmlFiles).toEqual(["index.html", "game/index.html", "a.htm", "more/help.HTML"]);
    expect(fs.existsSync(path.join(dir, "game/index.html"))).toBe(true);
  });

  it("rejects zip-slip and cleans up partial uploads", async () => {
    // Replace both filename records after archiver sanitizes the input.
    const zip = await makeZip("index.html", "xx/escape.htm");
    const unsafe = Buffer.from(zip.toString("latin1").replaceAll("xx/escape.htm", "../escape.htm"), "latin1");
    expect((await upload(unsafe)).status).toBe(400);
    expect(fs.readdirSync(path.join(dataDir, "uploads"))).toEqual([]);
  });

  it("enforces upload media type and browser origin checks", async () => {
    const body = Buffer.alloc(0);
    expect((await upload(body, "application/json")).status).toBe(415);
    expect((await upload(body, "application/zip", { Origin: "https://example.org" })).status).toBe(403);
    expect((await upload(body, "application/zip", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  });

  it("GET /api/sample-game.zip downloads a playable archive", async () => {
    const sample = await rawRequest(server.port, "/api/sample-game.zip");
    expect(sample.status).toBe(200);
    expect(sample.headers["content-type"]).toBe("application/zip");
    expect(sample.headers["content-disposition"]).toBe('attachment; filename="keyboard-arcade-sample.zip"');
    const response = await upload(sample.body);
    expect(response.status).toBe(200);
    const { dir, htmlFiles } = JSON.parse(response.body.toString());
    expect(htmlFiles).toEqual(["index.html"]);
    for (const name of ["index.html", "game.js", "style.css"]) {
      expect(fs.readFileSync(path.join(dir, name))).toEqual(fs.readFileSync(path.join("fixtures/keyboard-arcade", name)));
    }
  });
});

describe("POST /api/projects", () => {
  const create = (body: object) => rawRequest(server.port, "/api/projects", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const read = (id: string) => YAML.parse(fs.readFileSync(path.join(dataDir, "manifests", id + ".yaml"), "utf8"));

  it.each(["https://example.org/play?q=1", "http://localhost:8080/", "http://127.0.0.1:3000"])(
    "registers %s with playable scenarios", async url => {
      const response = await create({ mode: "url", url, name: "Test game" });
      expect(response.status).toBe(201);
      const { projectId } = JSON.parse(response.body.toString());
      expect(read(projectId).targets[0]).toMatchObject(url.startsWith("https:")
        ? { type: "https-url", url, allowedOrigins: ["https://example.org"] }
        : { type: "local-url", url });
      expect(service.describeProject(projectId)).toMatchObject({
        name: "Test game", scenarios: [
          { mode: "explore", profile: "desktop", preset: "explore" }, { mode: "smoke" },
        ],
      });
      for (const scenarioId of ["explore", "smoke"]) service.startRun({ projectId, scenarioId });
    },
  );

  it.each(["index.html", "game.html"])("registers a static folder with %s", async entry => {
    const dir = path.join(dataDir, "game");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, entry), "<html></html>");
    const response = await create({ mode: "static-dir", dir, entry: entry === "index.html" ? undefined : entry });
    expect(response.status).toBe(201);
    expect(read(JSON.parse(response.body.toString()).projectId).targets[0]).toMatchObject({ dir, entry });
  });

  it("imports YAML with a name override and protects existing projects", async () => {
    const yaml = YAML.stringify({
      version: 1, projectId: "uploaded", name: "Original",
      targets: [{ id: "game", type: "local-url", url: "http://localhost:8080" }],
      scenarios: [{ id: "check", mode: "smoke", targetId: "game" }],
    });
    expect((await create({ mode: "manifest", yaml, name: "Custom" })).status).toBe(201);
    expect((await create({ mode: "manifest", yaml })).status).toBe(409);
    expect(read("uploaded").name).toBe("Custom");
    expect(service.listProjects()).toContainEqual(expect.objectContaining({ projectId: "uploaded", name: "Custom" }));
  });

  it("rejects invalid inputs without leaving manifests behind", async () => {
    for (const body of [
      { mode: "url", url: "http://example.org:8080" }, { mode: "url", url: "file:///game" },
      { mode: "static-dir", dir: path.join(dataDir, "missing") },
      { mode: "manifest", yaml: "[" }, { mode: "manifest", yaml: "projectId: ../escape" },
      { mode: "manifest", yaml: "projectId: incomplete" },
    ]) expect((await create(body)).status).toBe(400);
    expect(fs.readdirSync(path.join(dataDir, "manifests"))).toEqual([]);
  });
});

describe("agent configuration", () => {
  const save = (body: object) => rawRequest(server.port, "/api/agent-config", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  it("defaults to offline and preserves a secret without returning it", async () => {
    const url = server.url + "/api/agent-config";
    expect(await (await fetch(url)).json()).toMatchObject({ provider: "fake", language: "tr", hasApiKey: false });
    const settings = {
      language: "en", provider: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1", model: "test",
      timeoutMs: 2000, maxRetries: 0, allowExternalModel: false, analysisEngine: "api",
      contextSize: 8192, inputPrice: 0, outputPrice: 2.5,
    };
    const apiKey = "secret-test-key";
    for (const key of [apiKey, "   "]) {
      const res = await save({ ...settings, apiKey: key });
      expect(res.status).toBe(200);
      expect(res.body.toString()).not.toContain(apiKey);
    }
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "agent-config.json"), "utf8"));
    expect(stored).toEqual({ ...settings, secretRef: "default" });
    expect(stored.apiKey).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain(apiKey);
    const secrets = JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8"));
    expect(secrets.secrets.default).toBe(apiKey);
    const body = await (await fetch(url)).text();
    expect(body).not.toContain(apiKey);
    expect(JSON.parse(body)).toEqual({ ...settings, hasApiKey: true, apiKeyMasked: expect.stringContaining("••") });
  });

  it("switches language without changing the saved provider or key", async () => {
    await save({ provider: "openai-compat", baseUrl: "http://localhost/v1", model: "vision", apiKey: "secret" });
    expect((await save({ language: "en" })).status).toBe(200);
    expect((await save({ language: "fr" })).status).toBe(400);
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "agent-config.json"), "utf8"));
    expect(stored).toMatchObject({ language: "en", model: "vision" });
    expect(stored.apiKey).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8")).secrets.default).toBe("secret");
  });

  it("serves saved analysis until the project is deleted", async () => {
    const projectId = service.listProjects()[0]!.projectId;
    const file = path.join(service.projectsDir, projectId + ".analysis.json");
    const snapshot = { engine: "pi", savedAt: new Date().toISOString(), ok: true };
    fs.writeFileSync(file, JSON.stringify(snapshot));
    const read = async () => (await fetch(server.url + "/api/projects/" + projectId + "/analysis")).json();
    expect(await read()).toEqual({ found: true, ...snapshot });
    service.deleteProject(projectId);
    expect(await read()).toEqual({ found: false });
  });

  it("replays a detached analysis to reconnecting clients without starting a second capture", async () => {
    const post = (url: string, body: object) => rawRequest(server.port, url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const project = await post("/api/projects", { mode: "static-dir", dir: path.resolve("fixtures/keyboard-arcade") });
    const { projectId } = JSON.parse(project.body.toString());
    const endpoint = "/api/projects/" + projectId + "/analyze";
    const saved = async () => JSON.parse((await rawRequest(server.port, "/api/projects/" + projectId + "/analysis")).body.toString());
    expect(await saved()).toEqual({ found: false });
    expect((await post(endpoint, {})).status).toBe(400);
    await save({ language: "en", provider: "openai-compat", model: "vision", baseUrl: "http://127.0.0.1:1234/v1" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const capture = vi.spyOn(ChromiumDriver.prototype, "start").mockImplementation(async () => {
      await gate;
      throw new Error("Controlled capture failure");
    });
    const options = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
    try {
      const stream = server.url + endpoint + "?stream=1";
      const first = await fetch(stream, options);
      await first.body!.cancel();
      await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
      const running = await saved();
      expect(running).toMatchObject({ found: false, running: true, startedAt: expect.any(String) });
      expect(running.logs.length).toBeGreaterThan(0);
      const resume = stream + "&resume=" + encodeURIComponent(running.startedAt);
      const second = await fetch(resume, options);
      const thirdClient = await fetch(stream, options);
      release();
      for (const response of [second, thirdClient]) {
        const events = await response.text();
        expect(events).toContain(JSON.stringify(running.logs[0]));
        expect(events).toContain("event: error");
      }
      expect((await saved()).running).toBeUndefined();
      expect((await fetch(resume, options)).status).toBe(409);
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      release();
      capture.mockRestore();
    }
  });

  it("captures a static game, requests three localized proposals and snapshots a chosen goal", async () => {
    const post = (url: string, body: object) => rawRequest(server.port, url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const project = await post("/api/projects", { mode: "static-dir", dir: path.resolve("fixtures/keyboard-arcade") });
    const { projectId } = JSON.parse(project.body.toString());
    const endpoint = "/api/projects/" + projectId + "/analyze";
    const saved = async () => JSON.parse((await rawRequest(server.port, "/api/projects/" + projectId + "/analysis")).body.toString());
    expect(await saved()).toEqual({ found: false });
    expect((await post(endpoint, {})).status).toBe(400);
    const analysis = {
      genre: "Arcade", summary: "Keyboard game", controls: ["Space"],
      proposals: ["Jump", "Pause", "Restart"].map(title => ({
        title, description: "Check " + title, goal: title + " during play", focus: "Input", profile: "mobile-portrait",
      })),
    };
    let request = "";
    let route = "";
    let modelRequests = 0;
    const mock = http.createServer(async (req, res) => {
      modelRequests++;
      route = req.url ?? "";
      request = (await buffer(req)).toString();
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(analysis) } }] }));
    });
    await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
    try {
      const address = mock.address();
      if (!address || typeof address === "string") throw new Error("Missing mock address");
      await save({ language: "en", provider: "openai-compat", model: "vision", baseUrl: "http://127.0.0.1:" + address.port + "/v1" });
      const result = await post(endpoint, {});
      expect(result.status, result.body.toString().slice(0, 150)).toBe(200);
      const data = JSON.parse(result.body.toString());
      expect(data).toMatchObject({ ok: true, language: "en", analysis, cached: false, cacheState: "miss" });
      const snapshot = await saved();
      expect(snapshot).toEqual({ ...data, found: true, engine: "api", savedAt: expect.any(String) });
      expect(data.screenshotDataUrl).toMatch(/^data:image\/jpeg;base64,\/9j/);
      expect(route).toBe("/v1/chat/completions");
      expect(modelRequests).toBe(1);
      const { messages } = JSON.parse(request);
      expect(messages[0].content).toContain("Respond in English.");
      expect(messages[1].content[1].image_url.url).toBe(data.screenshotDataUrl);
      expect(JSON.parse(messages[1].content[0].text)).toHaveProperty("canvasCount");

      // Same immutable build + config + prompt/schema revision + consent => cache hit, 0 model requests.
      const hit = await post(endpoint, {});
      expect(hit.status).toBe(200);
      const hitData = JSON.parse(hit.body.toString());
      expect(hitData).toMatchObject({ ok: true, analysis, cached: true, cacheState: "hit" });
      expect(modelRequests).toBe(1);
      expect(await saved()).toEqual(snapshot);
      const meta = JSON.parse((await rawRequest(server.port, "/api/projects/" + projectId + "/analysis?meta=1")).body.toString());
      expect(meta).toMatchObject({ found: true, cacheState: "hit" });
      expect(meta.cacheIdentity).toMatchObject({ analyzer: "api", provider: "openai-compat", model: "vision" });
      expect(JSON.stringify(meta)).not.toContain("secret");

      // Config change invalidates the cache.
      await save({ language: "en", provider: "openai-compat", model: "vision-2", baseUrl: "http://127.0.0.1:" + address.port + "/v1" });
      const invalidated = await post(endpoint, {});
      expect(invalidated.status).toBe(200);
      const invalidatedData = JSON.parse(invalidated.body.toString());
      expect(invalidatedData).toMatchObject({ cached: false, cacheState: "stale", analysis });
      expect(modelRequests).toBe(2);
      const refreshedSnapshot = await saved();
      expect(refreshedSnapshot.savedAt).not.toBe(snapshot.savedAt);

      const { goal, profile } = data.analysis.proposals[1];
      const input = { projectId, scenarioId: "explore", profileId: profile, goal };
      const run = JSON.parse((await post("/api/runs", input)).body.toString()).run;
      expect(service.store.getRunSnapshot(run.runId)).toMatchObject({ scenario: { goal }, profile: { id: profile } });
      expect(service.loadProject(projectId).parsed.scenarios.get("explore")?.goal).not.toBe(goal);
      analysis.proposals.pop();
      // Explicit refresh bypasses cache and fails without overwriting the saved result.
      expect((await post(endpoint + "?refresh=1", {})).status).toBe(502);
      expect(modelRequests).toBe(4);
      expect(await saved()).toEqual(refreshedSnapshot);
      service.deleteProject(projectId);
      expect(await saved()).toEqual({ found: false });
    } finally {
      mock.close();
    }
  }, 40000);

  it("runs OMP analysis in read-only JSON mode and stores the result", async () => {
    const oldBin = process.env.GAMETESTER_OMP_BIN;
    const oldArgs = process.env.GAMETESTER_OMP_ARGS;
    const tmp = tempDir("gqa-omp-analyze-");
    const startCapture = vi.spyOn(ChromiumDriver.prototype, "start").mockResolvedValue(undefined);
    const captureAnalysis = vi.spyOn(ChromiumDriver.prototype, "captureAnalysis").mockResolvedValue({
      info: { title: "Mock game", viewport: { width: 800, height: 600 }, canvasCount: 1, buttons: [] },
      screenshotDataUrl: "data:image/jpeg;base64,bW9jaw==",
    });
    const closeCapture = vi.spyOn(ChromiumDriver.prototype, "close").mockResolvedValue(undefined);
    const script = path.join(tmp, "mock-omp-json.mjs");
    const analysis = {
      genre: "Arcade", summary: "Keyboard game", controls: ["Space"],
      proposals: ["Jump", "Pause", "Restart"].map((title) => ({
        title, description: "Check " + title, goal: title + " during play", focus: "Input", profile: "desktop",
      })),
    };
    fs.writeFileSync(script, `
      import fs from 'node:fs';
      import path from 'node:path';
      const models = JSON.parse(fs.readFileSync(path.join(process.env.OMP_AGENT_DIR, 'models.json'), 'utf8'));
      fs.writeFileSync(${JSON.stringify(path.join(tmp, "child-argv.json"))}, JSON.stringify(process.argv));
      if (models.providers['agent-studio'].apiKey !== 'regression-fake-key') process.exit(9);
      if (process.platform !== 'win32' && (fs.statSync(path.join(process.env.OMP_AGENT_DIR, 'models.json')).mode & 0o777) !== 0o600) process.exit(10);
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: ${JSON.stringify(JSON.stringify(analysis))} }] } }) + "\\n");
    `, "utf-8");
    process.env.GAMETESTER_OMP_BIN = process.execPath;
    process.env.GAMETESTER_OMP_ARGS = JSON.stringify([script]);
    try {
      const project = await rawRequest(server.port, "/api/projects", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "static-dir", dir: path.resolve("fixtures/keyboard-arcade") }),
      });
      expect(project.status).toBe(201);
      const { projectId } = JSON.parse(project.body.toString());
      expect((await save({ language: "en", provider: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1", model: "test-model", apiKey: "regression-fake-key", analysisEngine: "omp" })).status).toBe(200);
      const result = await rawRequest(server.port, `/api/projects/${projectId}/analyze`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      expect(result.status, result.body.toString().slice(0, 200)).toBe(200);
      const data = JSON.parse(result.body.toString());
      expect(data).toMatchObject({ engine: "omp", ok: true, language: "en", analysis });
      expect(JSON.parse(fs.readFileSync(path.join(tmp, "child-argv.json"), "utf8")).join(" ")).not.toContain("regression-fake-key");
      const tmpRoot = path.join(dataDir, "tmp");
      expect(fs.readdirSync(tmpRoot).filter((name) => name.startsWith("omp-agent-") || name.startsWith("omp-analyze-"))).toEqual([]);
      const saved = JSON.parse((await rawRequest(server.port, `/api/projects/${projectId}/analysis`)).body.toString());
      expect(saved).toEqual({ ...data, found: true, savedAt: expect.any(String) });
    } finally {
      if (oldBin === undefined) delete process.env.GAMETESTER_OMP_BIN;
      else process.env.GAMETESTER_OMP_BIN = oldBin;
      if (oldArgs === undefined) delete process.env.GAMETESTER_OMP_ARGS;
      else process.env.GAMETESTER_OMP_ARGS = oldArgs;
      startCapture.mockRestore();
      captureAnalysis.mockRestore();
      closeCapture.mockRestore();
      removeDir(tmp);
    }
  }, 40000);

  it("discovers models, scopes saved credentials and sanitizes provider responses", async () => {
    const auth: (string | undefined)[] = [];
    const mock = http.createServer((req, res) => {
      auth.push(req.headers.authorization);
      if (req.url !== "/v1/models") {
        res.writeHead(401).end(req.headers.authorization);
        return;
      }
      res.end(JSON.stringify({ data: [
        { id: "alpha", context_length: 8192, pricing: { prompt: "0.000001", completion: "0.000002" } },
        { id: "beta", context_window: "4096", pricing: { input: 0, output: 0.000003 } },
        { id: "gamma", max_context_tokens: 2048 },
        { id: "manual" }, { id: req.headers.authorization },
      ] }));
    });
    await new Promise<void>(resolve => mock.listen(0, "127.0.0.1", resolve));
    try {
      const address = mock.address();
      if (!address || typeof address === "string") throw new Error("Missing mock address");
      const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
      const discover = (url: string, apiKey?: string) => rawRequest(server.port, "/api/agent-config/models", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: url, apiKey, allowExternalModel: false }),
      });
      expect((await save({ baseUrl, apiKey: "saved-secret", contextSize: null,
        inputPrice: null, outputPrice: null })).status).toBe(200);
      const result = await discover(baseUrl + "/", "  ");
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body.toString())).toEqual({ ok: true, models: [
        { id: "alpha", contextLength: 8192, inputPrice: 1, outputPrice: 2 },
        { id: "beta", contextLength: 4096, inputPrice: 0, outputPrice: 3 },
        { id: "gamma", contextLength: 2048 }, { id: "manual" },
      ] });
      await discover(baseUrl);
      await discover(baseUrl + "/other");
      const failed = await discover(baseUrl + "/other", "override-secret");
      expect(failed.status).toBe(502);
      expect(failed.body.toString()).not.toContain("override-secret");
      expect(auth).toEqual(["Bearer saved-secret", "Bearer saved-secret", undefined, "Bearer override-secret"]);
      expect((await discover("https://example.org/v1")).status).toBe(400);
    } finally {
      mock.close();
    }
  });

  it("does not forward a saved key when changing endpoints", async () => {
    const settings = { provider: "openai-compat", model: "test" };
    await save({ ...settings, baseUrl: "https://example.org/v1", apiKey: "private" });
    const changed = await save({ ...settings, baseUrl: "http://localhost:11434/v1" });
    expect(JSON.parse(changed.body.toString()).hasApiKey).toBe(false);
  });

  it("rejects invalid settings without writing a file", async () => {
    for (const body of [{ contextSize: 1.5 }, { inputPrice: -1 }, { outputPrice: -1 }, { baseUrl: "file:///tmp" }, { timeoutMs: -1 }, { maxRetries: 6 }, { provider: "openai-compat" }]) {
      expect((await save(body)).status).toBe(400);
    }
    expect(fs.existsSync(path.join(dataDir, "agent-config.json"))).toBe(false);
  });
});

function seedCompletedRun(): { runId: string; artifactId: string; image: Buffer } {
  const started = service.startRun({ projectId: "fixtures", scenarioId: "dom-menu-smoke" });
  const runId = started.run.runId;
  const claimed = service.store.claimNextRun("ui-test-worker", 60000)!;
  const fence = { owner: "ui-test-worker", generation: claimed.leaseGeneration };
  service.store.updateRun(runId, { state: "running", startedAt: new Date().toISOString() }, fence);
  const runDir = service.runDir(runId);
  fs.mkdirSync(path.join(runDir, "artifacts"), { recursive: true });
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const relPath = "artifacts/obs_000001_full.png";
  writeFileAtomic(path.join(runDir, relPath), image);
  const artifact = service.store.addArtifact(
    {
      runId,
      kind: "issue_png",
      relPath,
      mime: "image/png",
      bytes: image.byteLength,
      sha256: "a".repeat(64),
    },
    fence,
  );
  service.store.addFinding(
    {
      findingId: "fnd_ui0001",
      runId,
      class: "confirmed",
      severity: "P1",
      confidence: "high",
      category: "ux",
      title: "UI test finding",
      description: "finding description",
      evidenceIds: ["obs_000001"],
      createdAt: new Date().toISOString(),
    },
    fence,
  );
  service.store.updateRun(runId, { state: "collecting" }, fence);
  service.store.updateRun(
    runId,
    {
      state: "completed",
      verdict: "failed",
      stopReason: "goal_completed",
      finishedAt: new Date().toISOString(),
      elapsedWallMs: 1234,
      actionsCount: 3,
    },
    fence,
  );
  return { runId, artifactId: artifact.artifactId, image };
}

describe("local Web UI server", () => {
  it("serves the UI assets with strict security headers", async () => {
    const html = await fetch(`${server.url}/`);
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("x-frame-options")).toBe("DENY");
    expect(await html.text()).toContain("Gameplay QA");
    const js = await fetch(`${server.url}/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    const css = await fetch(`${server.url}/style.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
    const health = await fetch(`${server.url}/api/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; version: string; workerAvailable: boolean };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.workerAvailable).toBe(false);
  });

  it("refuses non-loopback bind addresses", async () => {
    await expect(startUiServer({ service, host: "0.0.0.0", port: 0 })).rejects.toThrow(/127\.0\.0\.1/);
    await expect(startUiServer({ service, host: "::", port: 0 })).rejects.toThrow(/127\.0\.0\.1/);
    await expect(startUiServer({ service, host: "192.168.1.10", port: 0 })).rejects.toThrow(/127\.0\.0\.1/);
  });

  it("validates Host, Origin, Sec-Fetch-Site and Content-Type on mutations", async () => {
    const badHost = await rawRequest(server.port, "/api/health", { headers: { Host: "evil.example" } });
    expect(badHost.status).toBe(403);

    const badOrigin = await rawRequest(server.port, "/api/runs", {
      method: "POST",
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: "http://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ projectId: "fixtures", scenarioId: "dom-menu-smoke" }),
    });
    expect(badOrigin.status).toBe(403);

    const crossSite = await rawRequest(server.port, "/api/runs", {
      method: "POST",
      headers: {
        Host: `127.0.0.1:${server.port}`,
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ projectId: "fixtures", scenarioId: "dom-menu-smoke" }),
    });
    expect(crossSite.status).toBe(403);

    const wrongType = await rawRequest(server.port, "/api/runs", {
      method: "POST",
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: `http://127.0.0.1:${server.port}`,
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ projectId: "fixtures", scenarioId: "dom-menu-smoke" }),
    });
    expect(wrongType.status).toBe(415);

    const ok = await rawRequest(server.port, "/api/runs", {
      method: "POST",
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: `http://127.0.0.1:${server.port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ projectId: "fixtures", scenarioId: "dom-menu-smoke" }),
    });
    expect(ok.status).toBe(201);
  });

  it("rejects JSON bodies over the size limit", async () => {
    const huge = JSON.stringify({
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      padding: "x".repeat(70 * 1024),
    });
    const res = await rawRequest(server.port, "/api/runs", {
      method: "POST",
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: `http://127.0.0.1:${server.port}`,
        "Content-Type": "application/json",
      },
      body: huge,
    });
    expect(res.status).toBe(413);
    const parsed = JSON.parse(res.body.toString("utf-8")) as { error: string };
    expect(parsed.error).toBe("payload_too_large");
  });

  it("starts, lists, deduplicates and cancels queued runs", async () => {
    const projects = await fetch(`${server.url}/api/projects`).then((r) => r.json()) as {
      projects: Array<{ projectId: string }>;
    };
    expect(projects.projects.some((p) => p.projectId === "fixtures")).toBe(true);
    const described = await fetch(`${server.url}/api/projects/fixtures`).then((r) => r.json()) as {
      scenarios: unknown[];
    };
    expect(described.scenarios.length).toBeGreaterThan(0);

    const createBody = JSON.stringify({
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      idempotencyKey: "ui-key-1",
    });
    const created = await fetch(`${server.url}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: createBody,
    });
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { run: { runId: string; state: string }; created: boolean };
    expect(createdJson.created).toBe(true);
    expect(createdJson.run.state).toBe("queued");
    const runId = createdJson.run.runId;

    const duplicate = await fetch(`${server.url}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: createBody,
    });
    expect(duplicate.status).toBe(200);
    const duplicateJson = (await duplicate.json()) as { run: { runId: string }; created: boolean };
    expect(duplicateJson.created).toBe(false);
    expect(duplicateJson.run.runId).toBe(runId);

    const list = await fetch(`${server.url}/api/runs`).then((r) => r.json()) as {
      runs: Array<{ runId: string; findingsCount: number }>;
    };
    expect(list.runs.some((r) => r.runId === runId)).toBe(true);

    const detail = await fetch(`${server.url}/api/runs/${runId}`).then((r) => r.json()) as {
      run: { state: string };
      artifacts: unknown[];
      findingsCount: number;
    };
    expect(detail.run.state).toBe("queued");
    expect(detail.findingsCount).toBe(0);

    // Non-terminal runs cannot be exported yet.
    const pendingArchive = await fetch(`${server.url}/api/runs/${runId}/archive`);
    expect(pendingArchive.status).toBe(409);

    const cancelled = await fetch(`${server.url}/api/runs/${runId}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(cancelled.status).toBe(200);
    const cancelledJson = (await cancelled.json()) as { run: { state: string; verdict: string } };
    expect(cancelledJson.run.state).toBe("cancelled");
    expect(cancelledJson.run.verdict).toBe("partial");
  });

  it("serves findings, registered artifacts, SSE events and the ZIP archive", async () => {
    const { runId, artifactId, image } = seedCompletedRun();

    const findings = await fetch(`${server.url}/api/runs/${runId}/findings`).then((r) => r.json()) as {
      findings: Array<{ findingId: string; title: string }>;
    };
    expect(findings.findings.map((f) => f.findingId)).toContain("fnd_ui0001");
    expect(findings.findings[0]!.title).toBe("UI test finding");

    const artifact = await fetch(`${server.url}/api/runs/${runId}/artifacts/${artifactId}`);
    expect(artifact.status).toBe(200);
    expect(artifact.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await artifact.arrayBuffer()).equals(image)).toBe(true);

    // Unregistered and traversal artifact ids are rejected.
    const unregistered = await fetch(`${server.url}/api/runs/${runId}/artifacts/art_doesnotexist`);
    expect(unregistered.status).toBe(403);
    const traversal = await fetch(`${server.url}/api/runs/${runId}/artifacts/..%2F..%2Fsecret`);
    expect([400, 403, 404]).toContain(traversal.status);

    // SSE stream for a terminal run sends the run snapshot and an end event.
    const controller = new AbortController();
    const sse = await fetch(`${server.url}/api/runs/${runId}/events`, { signal: controller.signal });
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    let streamText = "";
    for (let i = 0; i < 50 && !streamText.includes("event: end"); i++) {
      const chunk = await reader.read();
      if (chunk.done) break;
      streamText += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();
    expect(streamText).toContain("event: run");
    expect(streamText).toContain('"state":"completed"');
    expect(streamText).toContain("event: end");

    const archive = await fetch(`${server.url}/api/runs/${runId}/archive`);
    expect(archive.status).toBe(200);
    expect(archive.headers.get("content-type")).toBe("application/zip");
    expect(archive.headers.get("content-disposition")).toContain("attachment");
    const zipBytes = Buffer.from(await archive.arrayBuffer());
    expect(zipBytes.subarray(0, 2).toString("utf-8")).toBe("PK");
    expect(zipBytes.byteLength).toBeGreaterThan(100);
  });

  it("denies reading another run's artifact through a different run id", async () => {
    const first = seedCompletedRun();
    const second = service.startRun({ projectId: "fixtures", scenarioId: "dom-menu-smoke" });
    const cross = await fetch(
      `${server.url}/api/runs/${second.run.runId}/artifacts/${first.artifactId}`,
    );
    expect(cross.status).toBe(403);
    const crossArchive = await fetch(`${server.url}/api/runs/${second.run.runId}/archive`);
    expect(crossArchive.status).toBe(409);
  });

  it("closes cleanly and stops accepting requests", async () => {
    const other = await startUiServer({ dataDir, port: 0 });
    const ok = await fetch(`${other.url}/api/health`);
    expect(ok.status).toBe(200);
    await other.close();
    await expect(fetch(`${other.url}/api/health`)).rejects.toThrow();
  });
});

describe("gameplay-qa ui CLI", () => {
  it("starts on an ephemeral loopback port and serves the UI", async () => {
    const dir = tempDir("gqa-ui-cli-");
    try {
      const child = spawnCli(["--data-dir", dir, "ui", "--port", "0"]);
      let url = "";
      try {
        await waitForCondition(() => {
          const match = /"url":\s*"(http:\/\/127\.0\.0\.1:\d+)"/.exec(child.getStdout());
          if (match) url = match[1]!;
          return url.length > 0;
        }, 20000, "ui server url");
        const res = await fetch(`${url}/`);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("Gameplay QA");
      } finally {
        child.child.kill();
        await child.exited;
      }
    } finally {
      removeDir(dir);
    }
  }, 30000);

  it("rejects a non-loopback host", async () => {
    const dir = tempDir("gqa-ui-cli-");
    try {
      const res = await runCli(["--data-dir", dir, "ui", "--host", "0.0.0.0", "--port", "0"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("127.0.0.1");
    } finally {
      removeDir(dir);
    }
  }, 30000);
});

describe("QA templates, batches, builds and project lifecycle", () => {
  const post = (url: string, body: object) => rawRequest(server.port, url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  it("serves the seven QA persona templates with ready-to-use goal prompts", async () => {
    const response = await rawRequest(server.port, "/api/qa-templates");
    expect(response.status).toBe(200);
    const { templates } = JSON.parse(response.body.toString()) as {
      templates: Array<{ id: string; title: string; goal: string; persona: string }>;
    };
    expect(templates).toHaveLength(7);
    expect(templates.map((t) => t.id)).toEqual([
      "00-autonomous-full-playtest",
      "01-first-time-novice-player",
      "02-chaos-breaker-adversarial",
      "03-ui-ux-visual-layout-auditor",
      "04-economy-progression-balance",
      "05-core-loop-smoke-and-edge-cases",
      "06-soak-stability-memory",
    ]);
    const novice = templates.find((t) => t.id === "01-first-time-novice-player")!;
    expect(novice.title).toContain("First-Time Novice");
    expect(novice.goal).toContain("Act as a first-time player");
    expect(novice.goal.length).toBeLessThanOrEqual(16_000);
    expect(novice.persona.length).toBeGreaterThan(20);
  });

  it("validates Markdown scopes and snapshots scaled playtime budgets", async () => {
    const goal = "# Scope\n\n- Check controls\n\n".padEnd(16_000, "x");
    const input = { projectId: "fixtures", scenarioId: "dom-menu-smoke", goal, durationMinutes: 180 };
    for (const durationMinutes of [0, 1.5, 181]) {
      expect((await post("/api/runs", { ...input, durationMinutes })).status).toBe(400);
    }
    expect((await post("/api/runs", { ...input, goal: goal + "x" })).status).toBe(400);
    const result = await post("/api/runs", input);
    expect(result.status).toBe(201);
    const { run } = JSON.parse(result.body.toString());
    expect(service.store.getRunSnapshot(run.runId)).toMatchObject({
      scenario: { goal },
      preset: {
        maxWallMs: 10_800_000, maxActions: 7200, maxModelCalls: 0,
        maxArtifactBytes: 500_000_000, maxIdleMs: 30_000,
      },
    });
  });

  it("queues desktop and mobile runs under one batchId and deduplicates by idempotency key", async () => {
    const body = {
      projectId: "fixtures",
      scenarioId: "dom-menu-smoke",
      profileIds: ["desktop", "mobile-portrait"],
      idempotencyKey: "both-devices-1",
    };
    const first = await post("/api/runs", body);
    expect(first.status).toBe(201);
    const firstJson = JSON.parse(first.body.toString()) as {
      run: { runId: string; batchId: string };
      runs: Array<{ runId: string; profileId: string; batchId: string }>;
      batchId: string;
      created: boolean;
    };
    expect(firstJson.created).toBe(true);
    expect(firstJson.runs).toHaveLength(2);
    expect(new Set(firstJson.runs.map((r) => r.batchId))).toEqual(new Set([firstJson.batchId]));
    expect(firstJson.runs.map((r) => r.profileId).sort()).toEqual(["desktop", "mobile-portrait"]);
    expect(firstJson.run.batchId).toBe(firstJson.batchId);
    for (const run of firstJson.runs) {
      expect(service.store.getRunSnapshot(run.runId)?.profile.id).toBe(run.profileId);
    }
    const duplicate = await post("/api/runs", body);
    expect(duplicate.status).toBe(200);
    const duplicateJson = JSON.parse(duplicate.body.toString()) as {
      runs: Array<{ runId: string }>;
      created: boolean;
    };
    expect(duplicateJson.created).toBe(false);
    expect(duplicateJson.runs.map((r) => r.runId)).toEqual(firstJson.runs.map((r) => r.runId));
  });

  it("versions builds without overwriting run snapshots, archives by default and confirms permanent delete", async () => {
    const gameDir = path.join(dataDir, "game-v1");
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, "index.html"), "<html><body>v1</body></html>");
    const created = await post("/api/projects", { mode: "static-dir", dir: gameDir, entry: "index.html", name: "Versioned" });
    expect(created.status).toBe(201);
    const { projectId } = JSON.parse(created.body.toString()) as { projectId: string };

    const run = await post("/api/runs", { projectId, scenarioId: "smoke" });
    expect(run.status).toBe(201);
    const runId = (JSON.parse(run.body.toString()) as { run: { runId: string } }).run.runId;
    expect(service.store.getRunSnapshot(runId)?.target).toMatchObject({ dir: gameDir });

    const archive = new ZipArchive({ zlib: { level: 0 } });
    const output = new PassThrough();
    const zipPromise = buffer(output);
    archive.pipe(output);
    archive.file(path.join("fixtures/keyboard-arcade/index.html"), { name: "index.html" });
    archive.file(path.join("fixtures/keyboard-arcade/game.js"), { name: "game.js" });
    await archive.finalize();
    const uploaded = await rawRequest(server.port, "/api/projects/upload-zip", {
      method: "POST", headers: { "Content-Type": "application/zip" }, body: await zipPromise,
    });
    expect(uploaded.status).toBe(200);
    const { dir } = JSON.parse(uploaded.body.toString()) as { dir: string };

    const buildResponse = await post(`/api/projects/${projectId}/builds`, { dir, entry: "index.html", label: "v2-zip" });
    expect(buildResponse.status).toBe(201);
    const builds = service.listBuilds(projectId);
    expect(builds.map((b) => b.version)).toEqual([1, 2]);
    expect(builds[1]!.label).toBe("v2-zip");
    expect(service.loadProject(projectId).parsed.manifest.targets[0]).toMatchObject({
      type: "static-dir",
      dir: path.join(dataDir, "builds", projectId, "v2"),
    });
    expect(fs.existsSync(path.join(dataDir, "builds", projectId, "v2", "game.js"))).toBe(true);
    expect(fs.existsSync(gameDir)).toBe(true);
    // The earlier run snapshot still points at the original build directory.
    expect(service.store.getRunSnapshot(runId)?.target).toMatchObject({ dir: gameDir });

    const archived = await rawRequest(server.port, `/api/projects/${projectId}`, { method: "DELETE" });
    expect(archived.status).toBe(200);
    expect(JSON.parse(archived.body.toString())).toMatchObject({ archived: true, projectId });
    expect(service.listProjects().some((p) => p.projectId === projectId)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "builds", projectId, "v2"))).toBe(true);

    const manifestYaml = YAML.stringify({
      version: 1, projectId: "permtest", name: "Permanent",
      targets: [{ id: "game", type: "local-url", url: "http://localhost:8080" }],
      scenarios: [{ id: "check", mode: "smoke", targetId: "game" }],
    });
    expect((await post("/api/projects", { mode: "manifest", yaml: manifestYaml })).status).toBe(201);
    const unconfirmed = await rawRequest(server.port, "/api/projects/permtest?mode=delete", { method: "DELETE" });
    expect(unconfirmed.status).toBe(400);
    expect(JSON.parse(unconfirmed.body.toString()).error).toBe("confirm_required");
    const confirmed = await rawRequest(server.port, "/api/projects/permtest?mode=delete&confirm=permtest", { method: "DELETE" });
    expect(confirmed.status).toBe(200);
    expect(service.listProjects().some((p) => p.projectId === "permtest")).toBe(false);
  });

  it("keeps connection keys in secrets.json, resolves profiles and migrates legacy plaintext configs", async () => {
    const settings = {
      language: "en", provider: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1", model: "fallback-model",
      timeoutMs: 2000, maxRetries: 0, allowExternalModel: false, analysisEngine: "api",
    };
    const saved = await post("/api/agent-config", {
      ...settings,
      apiKey: "top-secret",
      connections: [
        { id: "local", name: "Local LLM", baseUrl: "http://127.0.0.1:11434/v1", allowExternalModel: false, apiKey: "conn-secret" },
      ],
      modelProfiles: [
        { id: "fast", name: "Fast", provider: "openai-compat", connectionId: "local", model: "fast-model",
          analysisEngine: "api", inputPrice: 1, outputPrice: 2, cacheReadPrice: 0.5 },
      ],
      activeProfileId: "fast",
    });
    expect(saved.status).toBe(200);
    const body = JSON.parse(saved.body.toString());
    expect(body).toMatchObject({ baseUrl: "http://127.0.0.1:11434/v1", model: "fast-model", inputPrice: 1, outputPrice: 2, hasApiKey: true });
    expect(saved.body.toString()).not.toContain("conn-secret");
    expect(saved.body.toString()).not.toContain("top-secret");
    const configFile = fs.readFileSync(path.join(dataDir, "agent-config.json"), "utf8");
    expect(configFile).not.toContain("conn-secret");
    expect(configFile).not.toContain("top-secret");
    const stored = JSON.parse(configFile);
    expect(stored.connections[0].secretRef).toBe("conn:local");
    expect(stored.modelProfiles[0]).toMatchObject({ id: "fast", connectionId: "local" });
    const secrets = JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8"));
    expect(secrets.secrets["conn:local"]).toBe("conn-secret");
    expect(secrets.secrets.default).toBe("top-secret");

    // Saving the same connection without a key preserves the stored secret.
    const again = await post("/api/agent-config", {
      ...settings,
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "fast-model",
      connections: [{ id: "local", name: "Local LLM", baseUrl: "http://127.0.0.1:11434/v1", allowExternalModel: false }],
      modelProfiles: [{ id: "fast", name: "Fast", provider: "openai-compat", connectionId: "local", model: "fast-model",
        analysisEngine: "api", inputPrice: 1, outputPrice: 2, cacheReadPrice: 0.5 }],
      activeProfileId: "fast",
    });
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body.toString()).hasApiKey).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8")).secrets["conn:local"]).toBe("conn-secret");

    // Legacy plaintext configs are migrated on read.
    const legacy = { provider: "openai-compat", baseUrl: "http://127.0.0.1:9999/v1", model: "legacy", apiKey: "legacy-plain" };
    fs.writeFileSync(path.join(dataDir, "agent-config.json"), JSON.stringify(legacy));
    const migrated = await fetch(server.url + "/api/agent-config");
    expect(migrated.status).toBe(200);
    expect(await migrated.text()).not.toContain("legacy-plain");
    const migratedFile = fs.readFileSync(path.join(dataDir, "agent-config.json"), "utf8");
    expect(migratedFile).not.toContain("legacy-plain");
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8")).secrets.default).toBe("legacy-plain");
  });

  it("validates selections and clears stale references on clear or delete", async () => {
    const settings = {
      language: "en", provider: "openai-compat", baseUrl: "http://127.0.0.1:11434/v1", model: "base-model",
      timeoutMs: 2000, maxRetries: 0, allowExternalModel: false, analysisEngine: "api",
    };
    const connections = [
      { id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", allowExternalModel: false },
      { id: "cloud", name: "Cloud", baseUrl: "https://models.example.com/v1", allowExternalModel: true },
    ];
    const profiles = [
      { id: "fast", name: "Fast", provider: "openai-compat", connectionId: "local", model: "fast-model", analysisEngine: "api" },
      { id: "deep", name: "Deep", provider: "openai-compat", connectionId: "cloud", model: "deep-model", analysisEngine: "api" },
    ];
    const initialBody = {
      ...settings, apiKey: "top-secret",
      connections: [
        { ...connections[0], apiKey: "local-secret" },
        { ...connections[1], apiKey: "cloud-secret" },
      ],
      modelProfiles: profiles, activeProfileId: "fast", activeConnectionId: "local",
    };
    const initial = await post("/api/agent-config", initialBody);
    expect(initial.status).toBe(200);

    const preserved = await post("/api/agent-config", { ...settings, connections, modelProfiles: profiles });
    expect(preserved.status).toBe(200);
    expect(JSON.parse(preserved.body.toString())).toMatchObject({ activeProfileId: "fast", activeConnectionId: "local" });

    const cleared = await post("/api/agent-config", {
      ...settings, connections, modelProfiles: profiles, activeProfileId: null, activeConnectionId: null,
    });
    expect(cleared.status).toBe(200);
    expect(JSON.parse(cleared.body.toString())).toMatchObject({ activeProfileId: null, activeConnectionId: null });

    for (const bad of [
      { ...settings, connections, modelProfiles: profiles, activeProfileId: "missing" },
      { ...settings, connections, modelProfiles: profiles, activeConnectionId: "missing" },
      { ...settings, connections, modelProfiles: [{ ...profiles[0], connectionId: "missing" }], activeProfileId: "fast" },
    ]) {
      const rejected = await post("/api/agent-config", bad);
      expect(rejected.status).toBe(400);
      expect(JSON.parse(rejected.body.toString())).toMatchObject({ error: "config_error" });
    }

    expect((await post("/api/agent-config", initialBody)).status).toBe(200);
    const deleted = await post("/api/agent-config", {
      ...settings, connections: [connections[1]!], modelProfiles: profiles,
    });
    expect(deleted.status).toBe(200);
    const body = JSON.parse(deleted.body.toString());
    expect(body.activeConnectionId).toBeNull();
    expect(body.activeProfileId).toBe("fast");
    expect(body.connections).toHaveLength(1);
    expect(body.modelProfiles.find((p: { id: string }) => p.id === "fast").connectionId).toBeNull();
    expect(body.modelProfiles.find((p: { id: string }) => p.id === "deep").connectionId).toBe("cloud");
    const configFile = fs.readFileSync(path.join(dataDir, "agent-config.json"), "utf8");
    expect(configFile).not.toContain("top-secret");
    expect(configFile).not.toContain("local-secret");
    expect(configFile).not.toContain("cloud-secret");
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8")).secrets["conn:cloud"]).toBe("cloud-secret");

    const clearedActive = await post("/api/agent-config", {
      ...settings, connections: [connections[1]!], modelProfiles: body.modelProfiles, activeProfileId: null,
    });
    expect(clearedActive.status).toBe(200);
    expect(JSON.parse(clearedActive.body.toString()).activeProfileId).toBeNull();
  });
});
