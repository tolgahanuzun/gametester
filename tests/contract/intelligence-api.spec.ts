import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { buffer } from "node:stream/consumers";
import { ZipArchive } from "archiver";
import { expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import { startUiServer } from "../../src/ui/server.js";
import { removeDir, tempDir } from "../helpers.js";

// Large but valid synthetic mapping; no private game geometry or paid model.
function makeMap(buildDigest: string, rulesetVersion: string) {
  return {
    schemaVersion: "1.0", gameId: "map-upload-fixture", buildDigest, rulesetVersion,
    controls: { move: "drag" },
    rules: [{ id: "translate", type: "translation", directions: ["left", "right"], blockedBy: ["board_void", "occupied", "solid"] }],
    levels: Array.from({ length: 1000 }, (_, i) => ({
      id: "level-" + (i + 1),
      topology: { kind: "masked_grid", rows: 1, cols: 2, mask: ["11"] },
      goal: { type: "all_pieces_exited" },
      gates: [{ id: "exit", boundaryCells: [[0, 1]], outward: "right", accepts: { all: [{ op: "color_eq", value: "blue" }] } }],
    })),
  };
}

it("accepts a large mapping for a selected historical build and freezes the revision without changing map-free or visual-only runs", async () => {
  const root = tempDir("gqa-intelligence-api-");
  const original = path.join(root, "site-v1");
  const next = path.join(root, "site-v2");
  const projectId = "map-upload-fixture";
  const service = new PlaytestService({ dataDir: path.join(root, "data") });
  let server: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    for (const [dir, title] of [[original, "One"], [next, "Two"]] as const) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "index.html"), "<html><title>" + title + "</title></html>");
    }
    const manifest = path.join(root, "fixture.json");
    fs.writeFileSync(manifest, JSON.stringify({
      version: 1, projectId, name: "Map import fixture", model: { provider: "fake" },
      gameGuide: "Move a blue piece through a blue gate.",
      targets: [{ id: "game", type: "static-dir", dir: original }],
      presets: [{ id: "explore", maxWallMs: 900_000, maxActions: 120, maxModelCalls: 100 }],
      scenarios: [
        { id: "assist", targetId: "game", mode: "explore", profile: "desktop", preset: "explore", observationMode: "assisted-readonly", goal: "Clear the gate" },
        { id: "blind", targetId: "game", mode: "explore", profile: "desktop", preset: "explore", observationMode: "visual-only", goal: "Clear the gate" },
      ],
    }));
    service.registerProject(manifest);
    const v1 = service.recordInitialBuild(projectId, original, "index.html");
    const v2 = service.addProjectBuild(projectId, next);
    expect(v1.digest).not.toBe(v2.digest);
    server = await startUiServer({ service, port: 0 });
    const base = "http://127.0.0.1:" + server.port;
    async function get(endpoint: string) {
      const response = await fetch(base + endpoint);
      return { status: response.status, json: await response.json() };
    }
    async function post(endpoint: string, value: unknown) {
      const response = await fetch(base + endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });
      return { status: response.status, json: await response.json() };
    }
    const mapping = "/api/projects/" + projectId + "/mapping/assist";
    const historical = mapping + "?buildVersion=1";
    const current = mapping + "?buildVersion=2";
    const map = makeMap(v1.digest, "rules-v1");
    expect(Buffer.byteLength(JSON.stringify(map))).toBeGreaterThan(64 * 1024);
    expect(await get(historical)).toEqual({ status: 200, json: { map: null } });
    expect(await get(current)).toEqual({ status: 200, json: { map: null } });

    const imported = await post(historical, map);
    expect(imported).toMatchObject({ status: 201, json: {
      projectId, targetId: "game", buildDigest: v1.digest, levels: 1000,
    } });
    const mapVersion = imported.json.mapVersion;
    expect(mapVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(await get(historical)).toMatchObject({ status: 200, json: { map: {
      projectId, targetId: "game", buildDigest: v1.digest, gameId: map.gameId,
      mapVersion, levels: 1000, revision: 0, lessonCount: 0,
    } } });
    expect(await get(current)).toEqual({ status: 200, json: { map: null } });
    expect((await post(current, map)).status).toBe(400); // Wrong content digest.
    expect(await get(current)).toEqual({ status: 200, json: { map: null } });
    expect((await post("/api/projects", map)).status).toBe(413); // Generic limit unchanged.

    async function start(scenarioId: string, buildVersion: number) {
      const response = await post("/api/runs", {
        projectId, scenarioId, buildVersion, intelligence: { mode: "assist" },
      });
      expect(response.status).toBe(201);
      return response.json.run.runId as string;
    }
    const mapped = await start("assist", v1.version);
    const mapFree = await start("assist", v2.version);
    const blind = await start("blind", v1.version);
    const snapshot = () => service.store.getRunSnapshot(mapped);
    expect(snapshot()).toMatchObject({ buildVersion: 1, buildDigest: v1.digest,
      intelligence: { mapVersion, mode: "assist", knowledge: { revision: 0 } } });
    expect(service.store.getRunSnapshot(mapFree)?.intelligence).toBeUndefined();
    expect(service.store.getRunSnapshot(blind)?.intelligence).toBeUndefined();
    for (const runId of [mapped, mapFree, blind]) {
      expect(await get("/api/runs/" + runId + "/map-query?observationId=obs_0"))
        .toEqual({ status: 200, json: { advisory: null } });
    }

    const replacement = await post(historical, makeMap(v1.digest, "rules-v2"));
    expect(replacement.status).toBe(201);
    const secondVersion = replacement.json.mapVersion;
    expect(secondVersion).not.toBe(mapVersion);
    expect(snapshot()?.intelligence?.mapVersion).toBe(mapVersion);
    expect(snapshot()?.intelligence?.map.rulesetVersion).toBe("rules-v1");
    const subsequent = await start("assist", v1.version);
    expect(service.store.getRunSnapshot(subsequent)?.intelligence?.mapVersion).toBe(secondVersion);
    expect(await get(historical)).toMatchObject({ status: 200, json: { map: { mapVersion: secondVersion } } });
  } finally {
    if (server) await server.close();
    service.close();
    removeDir(root);
  }
});

it("allows an explicitly approved source map on a ZIP-imported visual-only project without changing the persisted scenario or guide requirements", async () => {
  const root = tempDir("gqa-source-map-zip-");
  const service = new PlaytestService({ dataDir: path.join(root, "data") });
  let server: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    server = await startUiServer({ service, port: 0 });
    const base = "http://127.0.0.1:" + server.port;
    async function jsonRequest(endpoint: string, method: string, value?: unknown) {
      const response = await fetch(base + endpoint, {
        method,
        ...(value === undefined ? {} : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(value),
        }),
      });
      return { status: response.status, json: await response.json() };
    }

    const archive = new ZipArchive({ zlib: { level: 0 } });
    const output = new PassThrough();
    const zipped = buffer(output);
    archive.pipe(output);
    archive.append(
      '<html><title>Synthetic gate</title><div id="level">level-1</div><div id="board"><i class="tile"></i></div></html>',
      { name: "index.html" },
    );
    await archive.finalize();
    const uploaded = await fetch(base + "/api/projects/upload-zip", {
      method: "POST", headers: { "content-type": "application/zip" },
      body: new Uint8Array(await zipped),
    });
    expect(uploaded.status).toBe(200);
    const upload = await uploaded.json();
    const created = await jsonRequest("/api/projects", "POST", {
      mode: "static-dir", dir: upload.dir, entry: "index.html", name: "Synthetic ZIP source map",
    });
    expect(created.status).toBe(201);
    const projectId = created.json.projectId as string;
    const [build] = service.listBuilds(projectId);
    expect(build?.version).toBe(1);
    const manifest = () => service.loadProject(projectId).parsed.manifest;
    expect(manifest().scenarios.find((scenario) => scenario.id === "explore")?.observationMode).toBe("visual-only");
    expect(manifest().gameGuide).toBeUndefined();

    const raw = makeMap(build!.digest, "zip-source-v1");
    const provenance = { kind: "source_confirmed", ref: "index.html" };
    const map = {
      ...raw,
      levels: raw.levels.slice(0, 1).map((level) => ({
        ...level, provenance, gates: level.gates.map((gate) => ({ ...gate, provenance })),
      })),
      rules: raw.rules.map((rule) => ({ ...rule, provenance })),
      visibleDom: { boardSelector: "#board", levelSelector: "#level", pieceSelector: ".tile", palette: { "rgb(20, 89, 210)": "blue" } },
    };
    const mapPath = "/api/projects/" + projectId + "/mapping/explore?buildVersion=1";
    const imported = await jsonRequest(mapPath, "POST", map);
    expect(imported.status).toBe(201);
    const mapVersion = imported.json.mapVersion;
    expect(await jsonRequest(mapPath, "GET")).toMatchObject({ status: 200, json: { map: {
      mapVersion, buildDigest: build!.digest, requiresSourceMapOptIn: true,
    } } });

    const request = { projectId, scenarioId: "explore", buildVersion: 1 };
    // The normal documented guide requirement is unchanged even with a map.
    expect((await jsonRequest("/api/runs", "POST", {
      ...request, intelligence: { mode: "auto", allowSourceMap: true },
    })).status).toBe(400);
    const gameGuide = "Move the blue tile through its blue exit.";
    expect((await jsonRequest("/api/projects/" + projectId + "/game-guide", "PUT", { gameGuide })).status).toBe(200);
    const baselineManifest = structuredClone(manifest());

    const plain = await jsonRequest("/api/runs", "POST", {
      ...request, intelligence: { mode: "auto" },
    });
    expect(plain.status).toBe(201);
    const defaultSnapshot = service.store.getRunSnapshot(plain.json.run.runId);
    expect(defaultSnapshot?.scenario.observationMode).toBe("visual-only");
    expect(defaultSnapshot?.intelligence).toBeUndefined();

    const approved = await jsonRequest("/api/runs", "POST", {
      ...request, intelligence: { mode: "auto", allowSourceMap: true },
    });
    expect(approved.status).toBe(201);
    expect(service.store.getRunSnapshot(approved.json.run.runId)).toMatchObject({
      scenario: { observationMode: "visual-only" },
      gameGuide,
      intelligence: { mapVersion, allowSourceMap: true, mode: "auto" },
    });
    expect(manifest()).toEqual(baselineManifest);

    // A later run does not inherit the former per-run opt-in.
    const later = await jsonRequest("/api/runs", "POST", { ...request, intelligence: { mode: "auto" } });
    expect(later.status).toBe(201);
    expect(service.store.getRunSnapshot(later.json.run.runId)?.intelligence).toBeUndefined();
  } finally {
    if (server) await server.close();
    service.close();
    removeDir(root);
  }
});
