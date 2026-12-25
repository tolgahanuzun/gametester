import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect,it } from "vitest";
import { computeBuildManifest } from "../../src/target/static-server.js";
import { PlaytestService } from "../../src/runner/service.js";
import { startWorker } from "../../src/runner/worker.js";
import { isTerminalState } from "../../src/contracts/run.js";
import { readCheckpoint } from "../../src/intelligence/checkpoint.js";
import { withModelSlot } from "../../src/intelligence/model-slots.js";
import { removeDir,tempDir } from "../helpers.js";

const game = `<!doctype html><meta charset="utf-8">
<title>Two small levels</title><style>body{margin:0;background:#fff}#board{position:absolute;left:120px;top:130px;width:144px;height:72px;background:#ddd;touch-action:none} .tile{position:absolute;top:2px;width:68px;height:68px;background:rgb(23, 79, 191);touch-action:none}</style>
<h1 id="level"></h1><div id="board"></div><button id="next" hidden>Next</button><p id="finished" hidden>Goal verified</p>
<script>
const board=document.getElementById('board'),marker=document.getElementById('level'),next=document.getElementById('next'),finish=document.getElementById('finished');
let level=localStorage.getItem('testProgress')==='L2'?'L2':'L1', column=0;
let starting=true;
function render(){
  marker.textContent=level;
  board.replaceChildren();
  const p=document.createElement('div');p.className='tile';p.style.left=(column*72+2)+'px';
  if(starting && (localStorage.getItem('private-note')||document.cookie)) marker.textContent='Shared state error';
  starting=false;
  let startX;
  p.onpointerdown=(e)=>{startX=e.clientX;p.setPointerCapture(e.pointerId);};
  p.onpointerup=(e)=>{
    const distance=Math.round((e.clientX-startX)/72);
    if(distance===0)return;
    if(column+distance>=2){
      board.replaceChildren();
      finish.hidden=false;next.hidden=(level==='L2');
      localStorage.setItem('private-note','not in allowlist');document.cookie='fixture_session=not_copied;SameSite=Lax';
    }else if(column+distance>=0){column+=distance;render();}
  };
  board.append(p);
}
next.onclick=()=>{level='L2';column=0;localStorage.setItem('testProgress','L2');finish.hidden=true;next.hidden=true;render();};
render();
</script>`;

async function until<T>(fn:()=>T,predicate:(value:T)=>boolean) {
  const start=Date.now();
  for (;;) {
    const value=fn();
    if (predicate(value)) return value;
    if (Date.now()-start>30_000) throw new Error("Timed out: "+JSON.stringify(value));
    await new Promise((resolve)=>setTimeout(resolve,45));
  }
}

it("forks actual Chromium browsers, promotes a verified winner, and validates the restored visible state",async ()=>{
  const dir=tempDir("gqa-branch-");
  const site=path.join(dir,"site");
  const manifest=path.join(dir,"qa.yml");
  const dataDir=path.join(dir,"store");
  fs.mkdirSync(site);
  fs.writeFileSync(path.join(site,"index.html"),game);
  const digest=computeBuildManifest(site).digest;
  fs.writeFileSync(manifest,JSON.stringify({
    version:1,projectId:"checkpoint-fixture",name:"Private checkpoint fixture",
    model:{provider:"fake"},targets:[{id:"web",type:"static-dir",dir:site}],
    presets:[{id:"rapid",maxWallMs:15_000,maxModelCalls:20,maxActions:20}],
    scenarios:[{id:"play",targetId:"web",mode:"explore",profile:"desktop",preset:"rapid",observationMode:"assisted-readonly",
      goal:"Explore this game"}],
  }));
  const service=new PlaytestService({dataDir});
  const worker=startWorker({dataDir,concurrency:3,pollMs:30});
  try {
    service.registerProject(manifest);
    const map={
      schemaVersion:"1.0",gameId:"branch-fixture",buildDigest:digest,rulesetVersion:"v1",
      controls:{move:"drag"},checkpoint:{localStorageKeys:["testProgress"],clock:"reset-at-level-entry"},
      visibleDom:{boardSelector:"#board",pieceSelector:".tile",levelSelector:"#level",completeSelector:"#finished",nextLevelSelector:"#next",palette:{"rgb(23, 79, 191)":"blue"}},
      rules:[{id:"slide",type:"translation",directions:["right","left"],blockedBy:["board_void","occupied","solid"]}],
      levels:["L1","L2"].map(id=>({id,topology:{kind:"masked_grid",rows:1,cols:2,mask:["11"]},goal:{type:"all_pieces_exited"},
        gates:[{id:"blue-exit",boundaryCells:[[0,1]],outward:"right",accepts:{all:[{op:"color_eq",value:"blue"}]}}]})),
    };
    service.importGameMap("checkpoint-fixture","play",map);
    const common={projectId:"checkpoint-fixture",scenarioId:"play"};
    expect(()=>service.startRunBatch({...common,intelligence:{mode:"auto",branches:2}})).toThrow(/independent scenario verifier/);
    const first=service.startRunBatch({...common,intelligence:{mode:"auto",branches:2,levelGoal:true}});
    expect(first.runs).toHaveLength(2);
    await until(()=>first.runs.map((r)=>service.getRun(r.runId)),runs=>runs.every((r)=>isTerminalState(r.state)));
    const summary=service.getIntelligenceBatch(first.batchId);
    expect(summary.branches.map((r)=>r.strategy)).toEqual(["safe","creative"]);
    expect(summary.branches.every((r)=>r.goalVerification==="verified_pass"&&r.modelCallsCount===0)).toBe(true);
    const winner=summary.winner!;
    expect(winner.nextCheckpointAvailable).toBe(true);
    const snap=service.store.getRunSnapshot(winner.runId)!;
    const checkpoint=readCheckpoint(dataDir,winner.runId,snap,snap.intelligence!);
    expect(checkpoint?.level).toBe("L2");
    expect(checkpoint?.localStorage).toEqual([{name:"testProgress",value:"L2"}]);
    expect(service.getRun(winner.runId).actionsCount).toBeGreaterThan(0);
    const resumed=service.startRunBatch({...common,intelligence:{mode:"auto",branches:2,levelGoal:true,checkpointRunId:winner.runId}});
    await until(()=>resumed.runs.map((r)=>service.getRun(r.runId)),runs=>runs.every((r)=>isTerminalState(r.state)));
    const race=service.getIntelligenceBatch(resumed.batchId);
    expect(race.branches.every((r)=>r.goalVerification==="verified_pass"&&r.restoredFrom===winner.runId)).toBe(true);
    expect(race.winner?.nextCheckpointAvailable).toBe(false);

    // The digest protects persisted checkpoint contents. A valid frozen start
    // is still rejected by the real browser when the expected board is wrong.
    await worker.stop();
    const corrupted=service.startRunBatch({...common,intelligence:{mode:"auto",branches:1,levelGoal:true,checkpointRunId:winner.runId}});
    const queued=service.store.getRunSnapshot(corrupted.runs[0]!.runId)!;
    queued.intelligence!.checkpoint!.fingerprint="0".repeat(64);
    const tamper=new DatabaseSync(service.dbPath);
    try { tamper.prepare("UPDATE run_snapshots SET snapshot_json=? WHERE run_id=?").run(JSON.stringify(queued),corrupted.runs[0]!.runId); }
    finally {tamper.close();}
    const guardWorker=startWorker({dataDir,pollMs:30,once:true});
    await guardWorker.done;
    const blocked=await until(()=>service.getRun(corrupted.runs[0]!.runId),r=>isTerminalState(r.state));
    expect(blocked.stopReason).toBe("restore_mismatch");
    expect(blocked.actionsCount).toBe(0);
    expect(service.getIntelligenceBatch(corrupted.batchId).winner).toBeNull();
  }finally{await worker.stop();service.close();removeDir(dir);}
},90_000);

it("admits no more than three concurrent model operations and aborts queued admission",async()=>{
  const dir=tempDir("gqa-model-slots-");
  const release: Array<()=>void>=[];
  const active: number[]=[];
  let peak=0;
  const controller=new AbortController();
  function operation(id:number) {
    active.push(id);peak=Math.max(peak,active.length);
    return new Promise<void>((resolve)=>release.push(()=>{active.splice(active.indexOf(id),1);resolve();}));
  }
  try {
    const first=[0,1,2].map((id)=>withModelSlot(dir,()=>operation(id)));
    const cancelled=withModelSlot(dir,()=>operation(3),controller.signal);
    const rejection=expect(cancelled).rejects.toMatchObject({name:"AbortError"});
    const last=withModelSlot(dir,()=>operation(4));
    await until(()=>active.length,n=>n===3);
    expect(active).toEqual([0,1,2]);
    controller.abort();
    await rejection;
    release.shift()!();
    await until(()=>active.includes(4),Boolean);
    while (release.length) release.shift()!();
    await Promise.all([...first,last]);
    expect(peak).toBe(3);
  }finally{removeDir(dir);}
});
