import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import jpeg from "jpeg-js";
import { afterEach, describe, expect, it } from "vitest";
import type { Cell } from "../../src/intelligence/map/index.js";
import { PlaytestService } from "../../src/runner/service.js";
import { computeBuildManifest } from "../../src/target/static-server.js";
import { removeDir, startTestWorker, tempDir, waitForCondition, waitForTerminal } from "../helpers.js";

const projectId = "synthetic-canvas-corridor";
const goalText = "Both gates cleared by game rules";
const guide = "Drag colored tiles through compatible exits. Move a blocker into the alcove to clear a path.";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

// Only the screen reveals the pieces. The test-only probe sentinel has no
// useful state and must never reach the model under map-only consent.
const GAME = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Canvas test puzzle</title>
<style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#111726;color:white;touch-action:none}
canvas{position:absolute;inset:0;width:100%;height:100%} #done{position:absolute;top:75vh;width:100%;text-align:center}
</style></head><body><canvas aria-label="Colored corridor puzzle"></canvas>
<p id="done" hidden>${goalText}</p>
<script>
(() => {
  window.__QA_PROBE__={sentinel:"private_probe_must_not_leave_browser"};
  const canvas = document.querySelector('canvas');
  const width = canvas.width = innerWidth, height = canvas.height = innerHeight;
  const x = Math.round(width * .14), y = Math.round(height * .32);
  const w = Math.round(width * .72), h = Math.round(height * .30);
  const cellWidth = w / 6, cellHeight = h / 3, graphics = canvas.getContext('2d');
  const tiles = new Map([
    ['blue', { row:1, col:1 }],
    ['red', { row:1, col:3 }],
  ]);
  function tile(rect, color) {
    graphics.fillStyle = color;
    graphics.fillRect(x+rect.col*cellWidth+cellWidth*.12,y+rect.row*cellHeight+cellHeight*.12,cellWidth*.76,cellHeight*.76);
  }
  function render() {
    graphics.clearRect(0,0,width,height);
    graphics.fillStyle = '#111726'; graphics.fillRect(0,0,width,height);
    graphics.fillStyle = '#20fc58'; graphics.fillRect(x-4,y-4,w+8,h+8);
    graphics.fillStyle = '#22293a'; graphics.fillRect(x,y,w,h);
    for(const [r,c] of [[0,3],[1,0],[1,1],[1,2],[1,3],[1,4],[1,5]]) {
      graphics.fillStyle='#657088';
      graphics.fillRect(x+c*cellWidth+1,y+r*cellHeight+1,cellWidth-2,cellHeight-2);
    }
    graphics.font = '18px sans-serif'; graphics.textAlign='center'; graphics.fillStyle='#fff';
    graphics.fillText('Red exit',x-cellWidth*.5,y+cellHeight*1.5);
    graphics.fillText('Blue exit',x+w+cellWidth*.5,y+cellHeight*1.5);
    for(const [name,position] of tiles) tile(position,name==='red'?'#f32032':'#1334ee');
  }
  render();
  let selected=null;
  function cell(event) {
    return {row: Math.floor((event.clientY-y)/cellHeight),col: Math.floor((event.clientX-x)/cellWidth)};
  }
  canvas.addEventListener('pointerdown',event=>{
    const c=cell(event);
    for(const [name,position] of tiles) {
      if(position.row===c.row && position.col===c.col) { selected=name; canvas.setPointerCapture(event.pointerId);break; }
    }
  });
  canvas.addEventListener('pointerup',event=>{
    const name=selected;selected=null;
    const p=tiles.get(name);if(!p)return;
    const dest=cell(event);
    const parked=name==='red' && p.col===3 && dest.col===3 &&
      ((p.row===1 && dest.row===0)||(p.row===0 && dest.row===1));
    if(parked){tiles.set(name,dest);render();return;}
    if(dest.row!==1 || p.row!==1 || dest.col!==(name==='blue'?6:-1))return;
    for(const [key,other] of tiles) {
      if(key!==name&&other.row===1&&other.col>Math.min(p.col,dest.col)&&other.col<Math.max(p.col,dest.col))return;
    }
    tiles.delete(name);render();
    if(tiles.size===0)document.querySelector('#done').hidden=false;
  });
})();
</script></body></html>`;

type Viewport = { width: number; height: number };
type DetectedPiece = { id: string; color: string; cells: Cell[]; lock: { status: "none" } };
type Frame = { observationId: string; pieces: DetectedPiece[]; boardRect: { x:number; y:number; width:number; height:number }; imageWidth:number };
type UserPart = { type: string; text?:string; image_url?:{ url:string } };

function decodeFrame(dataUrl: string, viewport:Viewport, observationId:string): Frame {
  if (!dataUrl.startsWith("data:image/jpeg;base64,")) throw new Error("Fixture requires a real current JPEG frame");
  const image = jpeg.decode(Buffer.from(dataUrl.split(",")[1]!, "base64"), { useTArray:true });
  const { width:w,height:h,data } = image;
  let minX=w,minY=h,maxX=-1,maxY=-1;
  const counters = { red:{n:0,x:0,y:0}, blue:{n:0,x:0,y:0} };
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const offset=(y*w+x)*4;
    const r=data[offset]!,g=data[offset+1]!,b=data[offset+2]!;
    if (g>150 && g>r+75 && g>b+60) {
      minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);
    }
    const name = r>150 && r>g+75 && r>b+75 ? "red" : b>150 && b>r+75 && b>g+75 ? "blue" : null;
    if (name) { const stat=counters[name];stat.n++;stat.x+=x+.5;stat.y+=y+.5; }
  }
  if (maxX<=minX||maxY<=minY) throw new Error("No visible board boundary in model image");
  // Derive CSS-space geometry from the screen's colored border, not from game
  // code or a preset move sequence. A few pixels of JPEG bleed are tolerable.
  const scaleX=viewport.width/w,scaleY=viewport.height/h;
  const left=minX*scaleX+4,top=minY*scaleY+4;
  const rect={x:left,y:top,width:(maxX+1-minX)*scaleX-8,height:(maxY+1-minY)*scaleY-8};
  const pieces: DetectedPiece[]=[];
  for (const [id,stat] of Object.entries(counters)) {
    if (stat.n===0) continue;
    const row=Math.floor((stat.y/stat.n*scaleY-rect.y)*3/rect.height);
    const col=Math.floor((stat.x/stat.n*scaleX-rect.x)*6/rect.width);
    pieces.push({id,color:id,cells:[[row,col]],lock:{status:"none"}});
  }
  return { observationId,pieces,boardRect:rect,imageWidth:w };
}
function makeMap(buildDigest: string) {
  return {
    schemaVersion:"1.0",gameId:projectId,buildDigest,rulesetVersion:"canvas-v1",
    controls:{move:"drag"},
    rules:[{id:"slide",type:"translation",directions:["up","down","left","right"],blockedBy:["board_void","occupied","solid"]}],
    levels:[{id:"corridor",topology:{kind:"masked_grid",rows:3,cols:6,mask:["000100","111111","000000"]},
      gates:[
        {id:"blue-out",boundaryCells:[[1,5]],outward:"right",accepts:{all:[{op:"color_eq",value:"blue"}]}},
        {id:"red-out",boundaryCells:[[1,0]],outward:"left",accepts:{all:[{op:"color_eq",value:"red"}]}},
      ],goal:{type:"all_pieces_exited"},
    }],
  };
}

async function localVision() {
  let prematureDone=false;
  const frames:Frame[]=[];
  const server=http.createServer((req,res)=>{
    const bytes:Buffer[]=[];
    req.on("data",(chunk:Buffer)=>bytes.push(chunk));
    req.on("end",()=>{
      try {
        const request=JSON.parse(Buffer.concat(bytes).toString("utf8")) as {
          messages:Array<{content:string|UserPart[]}>;
        };
        const messageParts=request.messages.flatMap(({content})=>typeof content==="string"?[{type:"text",text:content}]:content);
        const dataUrl=messageParts.find((part)=>part.type==="image_url")?.image_url?.url;
        const text=messageParts.map((part)=>part.text??"").join("\n");
        if (text.includes("private_probe_must_not_leave_browser")) throw new Error("Map-only opt-in leaked a hidden QA probe");
        const metadata=[...text.matchAll(/<UNTRUSTED_GAME_OBSERVATION>\s*(\{[^\n]+\})\s*<\/UNTRUSTED_GAME_OBSERVATION>/g)]
          .map((match)=>JSON.parse(match[1]!));
        const viewport=metadata.find((entry)=>entry.viewportCss)?.viewportCss as Viewport | undefined;
        const advisory=metadata.find((entry)=>entry.mapQuery)?.mapQuery;
        if (!dataUrl||!viewport||!advisory?.vision?.levels.some((level:{id:string})=>level.id==="corridor"))
          throw new Error("Canvas fixture did not receive a fresh frame and inferred-board contract");
        const frame=decodeFrame(dataUrl,viewport,advisory.observationId);
        frames.push(frame);
        const reply = prematureDone||frame.pieces.length===0 ? {plan:[],done:true,confidence:.99} :
          { plan:[],done:false,confidence:.99,boardObservation:{levelId:"corridor",pieces:frame.pieces,boardRect:frame.boardRect} };
        res.writeHead(200,{"Content-Type":"application/json"});
        res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(reply)}}],usage:{prompt_tokens:100,completion_tokens:25}}));
      } catch(error) { res.writeHead(500).end(String(error)); }
    });
  });
  await new Promise<void>((resolve)=>server.listen(0,"127.0.0.1",resolve));
  cleanup.push(()=>new Promise<void>((resolve)=>server.close(()=>resolve())));
  const address=server.address();
  if (!address||typeof address==="string") throw new Error("Local pixel classifier failed to bind");
  return {url:`http://127.0.0.1:${address.port}/v1`,frames,
    forcePrematureDone(){frames.length=0;prematureDone=true;}};
}

describe("Canvas-only map assistance in real Chromium",()=>{
  it("uses a new screenshot for every inferred action, never learns it as observed, and independently checks completion",async()=>{
    const root=tempDir("gqa-canvas-intelligence-");
    cleanup.push(()=>removeDir(root));
    const provider=await localVision();
    const site=path.join(root,"site"),dataDir=path.join(root,"data"),manifest=path.join(root,"qa.yaml");
    fs.mkdirSync(site);fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(site,"index.html"),GAME);
    fs.writeFileSync(path.join(dataDir,"agent-config.json"),JSON.stringify({
      language:"en",provider:"openai-compat",baseUrl:provider.url,model:"local-pixel-classifier",
      allowExternalModel:false,
    }));
    fs.writeFileSync(manifest,JSON.stringify({
      version:1,projectId,name:"Canvas corridor",gameGuide:guide,
      targets:[{id:"game",type:"static-dir",dir:site}],
      scenarios:[{id:"play",targetId:"game",mode:"explore",profile:"desktop",preset:"learn",
        goal:"Play through both exits",observationMode:"visual-only",
        terminalPostcondition:{type:"textVisible",text:goalText},
      }],
      presets:[{id:"learn",maxWallMs:900_000,maxActions:100,maxModelCalls:40,maxModelAttempts:40}],
    }));
    const service=new PlaytestService({dataDir});
    cleanup.push(()=>service.close());
    service.registerProject(manifest);
    service.importGameMap(projectId,"play",makeMap(computeBuildManifest(site).digest));
    const worker=startTestWorker(dataDir);
    cleanup.push(()=>worker.stop());
    const start=()=>service.startRun({projectId,scenarioId:"play",durationMinutes:15,
      intelligence:{mode:"auto",learn:true,allowSourceMap:true}}).run;
    const run=await waitForTerminal(service,start().runId,30_000);
    expect(run).toMatchObject({state:"completed",goalVerification:"verified_pass"});
    expect(service.store.getRunSnapshot(run.runId)?.scenario.observationMode).toBe("visual-only");
    expect(run.actionsCount).toBeGreaterThanOrEqual(4);
    expect(run.actionsCount).toBeLessThanOrEqual(5);
    expect(run.modelCallsCount).toBeGreaterThanOrEqual(4);
    expect(run.modelCallsCount).toBeLessThanOrEqual(6);
    expect(provider.frames.slice(0,4).map(({pieces})=>pieces.map((piece)=>[piece.color,...piece.cells[0]!]))).toEqual([
      [["red",1,3],["blue",1,1]],[["red",0,3],["blue",1,1]],[["red",0,3]],[["red",1,3]],
    ]);
    expect(provider.frames.slice(4).every((frame)=>frame.pieces.length===0)).toBe(true);
    expect(new Set(provider.frames.map(({observationId})=>observationId)).size).toBe(provider.frames.length);
    expect(provider.frames).toHaveLength(run.modelCallsCount);
    const timeline=service.getTimeline(run.runId);
    const mapped=timeline.filter((event)=>event.type==="action.result"&&event.mapGuard!==undefined);
    expect(mapped.map((event)=>event.mapGuard)).toEqual(Array(4).fill("unverified"));
    expect(mapped.map((event)=>event.observationBefore)).toEqual(provider.frames.slice(0,4).map((frame)=>frame.observationId));
    const drags=timeline.filter((event)=>event.type==="action.intent"&&event.policySource==="intelligence");
    expect(drags.map((event)=>event.input.kind)).toEqual(Array(4).fill("drag"));
    expect(timeline.filter((event)=>event.type==="model.decision")).toHaveLength(run.modelCallsCount);
    console.info("[canvas fixture] verified goal with real browser; local pixel classifier only",JSON.stringify({
      mapDrags:drags.length,modelCalls:run.modelCallsCount,actions:run.actionsCount,wallMs:run.elapsedWallMs,
    }));
    const metrics=JSON.parse(fs.readFileSync(path.join(service.runDir(run.runId),"metrics.json"),"utf8"));
    expect(metrics.intelligence).toMatchObject({mappedActions:4,inferredActions:4,verifiedTransitions:0,guardMisses:0,learningError:false});
    await waitForCondition(()=>service.getLearningReport(run.runId)?.status==="completed",7500,"canvas learning report");
    const report=service.getLearningReport(run.runId,true);
    expect(report).toMatchObject({evidenceRecords:4,observedRecords:0,verifiedLessons:0,publishedRevision:null});
    expect(report?.records).toHaveLength(4);
    expect(report?.records.every((record)=>record.provenance==="hypothesis")).toBe(true);
    expect(report?.unverifiedVisionCandidates).toEqual(expect.arrayContaining([expect.objectContaining({
      status:"candidate",strategy:{kind:"clear_blocker",blockerColor:"red",targetColor:"blue",gateColor:"blue"},
    })]));

    // A model's successful-looking response alone cannot produce a passed run.
    provider.forcePrematureDone();
    const early=await waitForTerminal(service,start().runId,30_000);
    expect(early.goalVerification).not.toBe("verified_pass");
    expect(early.verdict).not.toBe("passed");
    expect(early.actionsCount).toBe(0);
    expect(provider.frames[0]?.pieces).toHaveLength(2);
  },65_000);
});
