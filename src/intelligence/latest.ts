import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../report/exporter.js";
import type { MapAdvisory } from "./runtime.js";

function location(dataDir: string, runId:string):string {
  if (!/^run_[a-f0-9]{16}$/.test(runId)) throw new Error("Invalid map run ID");
  return path.join(dataDir,"intelligence","observations",runId+".json");
}

// Overwrite, not an unbounded frame corpus; raw source and save state are
// excluded. Exact observation IDs prevent querying a later screen by mistake.
export function saveMapAdvisory(dataDir:string,runId:string,value:MapAdvisory):void {
  const file=location(dataDir,runId);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const {vision:_sourceMetadata,...advice}=value;
  writeFileAtomic(file,JSON.stringify(advice));
}
export function readMapAdvisory(dataDir:string,runId:string,observationId:string,expectedMapVersion:string):MapAdvisory|null {
  try {
    const value=JSON.parse(fs.readFileSync(location(dataDir,runId),"utf8")) as MapAdvisory;
    return value.observationId===observationId && value.mapVersion===expectedMapVersion ? value:null;
  } catch { return null; }
}
