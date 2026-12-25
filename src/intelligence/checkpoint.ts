import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { sha256Buffer, writeFileAtomic } from "../report/exporter.js";
import { boardFingerprint, type FrozenIntelligence } from "./runtime.js";
import type { BoardState } from "./map/index.js";
import type { Observation } from "../contracts/observation.js";
import type { RunSnapshot } from "../contracts/snapshot.js";

const CheckpointSchema = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  level: z.string().min(1),
  observationId: z.string().min(1),
  sourceRunId: z.string().regex(/^run_[a-f0-9]{16}$/),
  localStorage: z.array(z.object({ name:z.string().min(1).max(128),value:z.string().max(1_048_576) }).strict()).max(32),
}).strict();
export type EngineCheckpoint = z.infer<typeof CheckpointSchema>;

export function checkpointFingerprint(board: BoardState, observation: Observation): string {
  return sha256Buffer(JSON.stringify([
    boardFingerprint(board),board.phase,observation.viewportCss,board.calibration?.boardRect ?? null,
    board.clock?.remainingSeconds ?? null,board.counters.moves ?? null,
  ]));
}

function location(dataDir:string,runId:string): string {
  if (!/^run_[a-f0-9]{16}$/.test(runId)) throw new Error("Invalid checkpoint run");
  return path.join(dataDir,"intelligence","checkpoints",runId+".json");
}

function identity(snapshot:RunSnapshot, engine:FrozenIntelligence): string {
  return sha256Buffer(JSON.stringify([
    snapshot.projectId,snapshot.target.id,snapshot.buildDigest,engine.mapVersion,snapshot.scenario.id,
    snapshot.scenario.goal??null,snapshot.scenario.seed??null,snapshot.profile,
    snapshot.preset.pauseGameClockDuringDecision===true,snapshot.target.type==="static-dir"?snapshot.target.query??null:null,
  ]));
}

export function writeCheckpoint(
  dataDir:string,runId:string,snapshot:RunSnapshot,engine:FrozenIntelligence,board:BoardState,obs:Observation,
  localStorage:EngineCheckpoint["localStorage"],
): EngineCheckpoint {
  const file=location(dataDir,runId);
  const payload = {
    sourceRunId:runId,level:board.levelId,observationId:obs.observationId,
    fingerprint:checkpointFingerprint(board,obs),localStorage,
  };
  const checkpoint = CheckpointSchema.parse({...payload,digest:sha256Buffer(JSON.stringify([identity(snapshot,engine),payload]))});
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  writeFileAtomic(file,JSON.stringify(checkpoint));
  fs.chmodSync(file,0o600);
  return checkpoint;
}

export function readCheckpoint(dataDir:string,runId:string,snapshot:RunSnapshot,engine:FrozenIntelligence): EngineCheckpoint | null {
  try {
    const checkpoint=CheckpointSchema.parse(JSON.parse(fs.readFileSync(location(dataDir,runId),"utf8")));
    const {digest,fingerprint,level,observationId,sourceRunId,localStorage}=checkpoint;
    const actual=sha256Buffer(JSON.stringify([identity(snapshot,engine),{sourceRunId,level,observationId,fingerprint,localStorage}]));
    return actual===digest && sourceRunId===runId ? checkpoint:null;
  } catch { return null; }
}
