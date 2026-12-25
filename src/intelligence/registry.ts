import fs from "node:fs";
import path from "node:path";
import { IdSchema } from "../contracts/manifest.js";
import { InvalidInputError } from "../contracts/errors.js";
import { sha256Buffer, writeFileAtomic } from "../report/exporter.js";
import { parseGameMap, type GameMap } from "./map/index.js";

export interface VersionedGameMap {
  mapVersion: string;
  map: GameMap;
}

function mapDirectory(dataDir: string, projectId: string, targetId: string, buildDigest: string | null): string {
  if (buildDigest !== null && !/^[a-f0-9]{64}$/.test(buildDigest)) {
    throw new InvalidInputError("Invalid build digest");
  }
  return path.join(dataDir, "intelligence", "maps", IdSchema.parse(projectId), IdSchema.parse(targetId), buildDigest ?? "url");
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]));
  }
  return value;
}

export function saveGameMap(dataDir: string, projectId: string, targetId: string, digest: string | null, value: unknown): VersionedGameMap {
  const map = parseGameMap(value, { expectedBuildDigest: digest });
  if (map.buildDigest !== digest) throw new InvalidInputError("Game map does not match the selected build");
  const json = JSON.stringify(sorted(map));
  const mapVersion = sha256Buffer(json);
  const dir = mapDirectory(dataDir, projectId, targetId, digest);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(path.join(dir, `${mapVersion}.json`), json);
  writeFileAtomic(path.join(dir, "active"), mapVersion);
  return { map, mapVersion };
}

export function readGameMap(dataDir: string, projectId: string, targetId: string, digest: string | null): VersionedGameMap | null {
  const dir = mapDirectory(dataDir, projectId, targetId, digest);
  let mapVersion: string;
  try {
    mapVersion = fs.readFileSync(path.join(dir, "active"), "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!/^[a-f0-9]{64}$/.test(mapVersion)) throw new InvalidInputError("Invalid active game-map revision");
  const json = fs.readFileSync(path.join(dir, `${mapVersion}.json`), "utf8");
  if (sha256Buffer(json) !== mapVersion) throw new InvalidInputError("Stored game map failed integrity validation");
  const map = parseGameMap(JSON.parse(json), { expectedBuildDigest: digest });
  if (map.buildDigest !== digest) throw new InvalidInputError("Stored game map does not match the selected build");
  return { mapVersion, map };
}
