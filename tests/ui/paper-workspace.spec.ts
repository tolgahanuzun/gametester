import fs from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { expect, it } from "vitest";
import { PlaytestService } from "../../src/runner/service.js";
import { startUiServer } from "../../src/ui/server.js";
import { removeDir, startTestWorker, tempDir, waitForTerminal } from "../helpers.js";

function fixture(root: string) {
  const v1 = path.join(root, "build-one"), v2 = path.join(root, "build-two");
  const html = (version: string) => '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Gate Workshop</title><style>body{background:#163b2b;color:white;font:24px system-ui;margin:0}button{position:fixed;inset:30%;' +
    'background:#f7b84e;color:#182e23;border:0;border-radius:16px;font:inherit}</style>' +
    '<button onclick="this.textContent=\'Build ' + version + ' verified\'">Start build ' + version + '</button></html>';
  for (const [dir, version] of [[v1,"One"], [v2,"Two"]] as const) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "index.html"), html(version));
  }
  const manifest = path.join(root, "workshop.json");
  fs.writeFileSync(manifest, JSON.stringify({
    version: 1, projectId: "gate-workshop", name: "Gate Workshop",
    targets: [{ id: "game", type: "static-dir", dir: v1, entry: "index.html" }],
    scenarios: [
      { id: "Quick readiness", targetId: "game", mode: "smoke", profile: "desktop", preset: "default" },
      { id: "release-regression", targetId: "game", mode: "replay", profile: "desktop", preset: "default",
        steps: [{ action: { kind: "tap", at: { x: 0.5, y: 0.5 } }, screenshot: true }],
        terminalPostcondition: { type: "textVisible", text: "Build One verified" } },
    ].map(s => ({ ...s, id: s.id.toLowerCase().replaceAll(" ", "-") })),
  }));
  return { manifest, v1, v2 };
}

async function visible(page: Page, selector: string) {
  await page.locator(selector).first().waitFor({ state: "visible", timeout: 15000 });
}

async function checkLayout(page: Page, name: string) {
  const view = await page.evaluate(() => ({
    width: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
    theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
  }));
  expect(view.content, name + " must fit without page-wide horizontal scroll").toBeLessThanOrEqual(view.width);
}

it("uses the real Paper planner, versioned builds, saved plans, queued batches, cancellation and evidence", async () => {
  const dir = tempDir("gqa-paper-ui-");
  const source = fixture(dir);
  const service = new PlaytestService({ dataDir: path.join(dir, "data") });
  service.registerProject(source.manifest);
  service.recordInitialBuild("gate-workshop", source.v1, "index.html");
  service.addProjectBuild("gate-workshop", source.v2, { label: "Second build" });
  const server = await startUiServer({ service, port: 0 });
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.GAMEPLAY_QA_CHROMIUM_NO_SANDBOX !== "1" });
  let worker: ReturnType<typeof startTestWorker> | undefined;
  const output = process.env.GQA_PAPER_SCREENSHOTS;
  const snap = async (page: Page, name: string) => {
    if (!output) return;
    fs.mkdirSync(output, { recursive: true });
    await page.screenshot({ path: path.join(output, name + ".png"), fullPage: true, animations: "disabled" });
  };
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    page.on("dialog", dialog => { void dialog.accept(); });
    await page.goto(server.url + "/#new");
    await visible(page, "#mode-cards");
    await page.locator("#mode-cards input[value=replay]").waitFor();
    await page.locator("#mode-cards input[value=replay]").focus();
    await page.keyboard.press("Space");
    await page.locator("#profile-cards input[value=mobile-portrait]").check();
    await page.locator("#build-select").selectOption("1");
    expect(await page.locator("#summary-count").textContent()).toBe("2");
    expect(await page.locator("#summary-sharing").textContent()).toMatch(/does not send|veri gönderilmez/i);
    await page.locator("#save-plan").click();
    await page.locator("#paper-dialog input").fill("Release regression");
    await page.locator("#paper-dialog form button").click();
    await page.locator("#paper-dialog").waitFor({ state: "hidden" });
    expect(service.listTestPlans("gate-workshop")[0]?.config).toMatchObject({ buildVersion: 1, scenarioId: "release-regression", profileIds: ["desktop", "mobile-portrait"] });
    await page.locator("#plans-open").click();
    await page.locator(".saved-plan-row button").click();
    await page.locator("#paper-dialog").waitFor({ state: "hidden" });
    await page.locator("#language").selectOption("tr");
    await page.waitForFunction(() => document.documentElement.lang === "tr");
    await checkLayout(page, "desktop planner");
    const startRect = await page.locator("#start").boundingBox();
    expect(startRect!.y + startRect!.height).toBeLessThan(960);
    await snap(page, "paper-planner-desktop");
    await page.locator("#start").click();
    await page.waitForURL(url => url.hash.startsWith("#batch/"));
    await visible(page, "#desk-active .desk-device-row");
    const id = decodeURIComponent(new URL(page.url()).hash.split("/")[1]!);
    const batch = service.getBatchSummary(id);
    expect(batch.queued).toBe(2);
    for (const run of batch.runs) {
      expect(service.store.getRunSnapshot(run.runId)).toMatchObject({
        buildVersion: 1, testPlan: { name: "Release regression", version: 1 },
      });
    }
    expect((await page.request.get(server.url + "/api/batches/" + id + "/archive")).status()).toBe(409);
    await page.locator("#desk-active .btn-danger").click();
    await expect.poll(() => service.getBatchSummary(id).cancelled).toBe(2);
    await page.locator("#desk-result button").filter({ hasText: "Başarısız testleri tekrar çalıştır" }).click();
    await page.waitForURL(url => url.hash.startsWith("#batch/") && !url.hash.endsWith(id));
    const rerunId = decodeURIComponent(new URL(page.url()).hash.split("/")[1]!);
    worker = startTestWorker(service.dataDir, { concurrency: 2 });
    const runs = await Promise.all(service.getBatchSummary(rerunId).runs.map(run => waitForTerminal(service, run.runId, 35000)));
    expect(runs.map(run => [run.profileId, run.verdict, run.goalVerification, run.modelCallsCount])).toEqual([
      ["desktop", "passed", "verified_pass", 0], ["mobile-portrait", "passed", "verified_pass", 0],
    ]);
    await visible(page, "#desk-result a[download]");
    for (const run of runs) {
      const thumb = service.store.listArtifacts(run.runId).find(a => a.kind === "thumbnail")!;
      expect(thumb.mime).toBe("image/webp");
      const thumbnailUrl = server.url + "/api/runs/" + run.runId + "/artifacts/" + thumb.artifactId;
      const imageResponse = await page.request.get(thumbnailUrl);
      expect(imageResponse.headers()["content-type"]).toBe("image/webp");
      expect((await imageResponse.body()).toString("ascii", 8, 12)).toBe("WEBP");
      const decoded = await page.evaluate(async (src) => {
        const img = new Image();
        img.src = src;
        await img.decode();
        return img.naturalWidth;
      }, thumbnailUrl);
      expect(decoded).toBeGreaterThan(0);
      expect(decoded).toBeLessThanOrEqual(540);
    }
    const archive = await page.request.get(server.url + "/api/batches/" + rerunId + "/archive");
    expect(archive.ok()).toBe(true);
    const zip = await archive.body();
    expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(zip.includes(Buffer.from("batch-report.md"))).toBe(true);
    expect(zip.includes(Buffer.from("runs/" + runs[0]!.runId + ".zip"))).toBe(true);
    const markdown = await page.request.get(server.url + "/api/batches/" + rerunId + "/report").then(r => r.json());
    expect(markdown.markdown).toContain(runs[1]!.runId);
    await checkLayout(page, "desktop release desk");
    await snap(page, "paper-desk-desktop");
    const batchUrl = page.url();
    for (const [width, height] of [[1280, 800], [768, 1024], [390, 844], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      for (const lang of ["tr", "en"] as const) {
        await page.locator("#language").selectOption(lang);
        await page.waitForFunction(value => document.documentElement.lang === value, lang);
        await checkLayout(page, "release " + width + "/" + lang);
        if (width === 390 && lang === "tr") await snap(page, "paper-desk-mobile");
        await page.goto(server.url + "/#new");
        await visible(page, "#mode-cards .mode-card");
        await checkLayout(page, "planner " + width + "/" + lang);
        if (width === 390 && lang === "tr") {
          await page.locator("#mode-cards input[value=replay]").check();
          await snap(page, "paper-planner-mobile");
          await page.locator("#nav-toggle").click();
          expect(await page.locator("#nav-toggle").getAttribute("aria-expanded")).toBe("true");
        }
        await page.goto(batchUrl);
        await visible(page, "#desk-recent .desk-table");
      }
    }
    for (const theme of ["graphite", "terminal", "paper"] as const) {
      await page.locator("#theme").selectOption(theme);
      await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
      await checkLayout(page, "alternate theme " + theme);
    }
    await page.locator("#desk-active .primary").click();
    await page.waitForURL(url => url.hash.startsWith("#run/"));
    await visible(page, "#detail .tabs");
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await worker?.stop();
    await server.close();
    service.close();
    removeDir(dir);
  }
}, 120000);

it("offers the local QA preset for an existing project without rewriting its explicit cap", async () => {
  const dir = tempDir("gqa-paper-local-qa-");
  const source = fixture(dir);
  const manifest = JSON.parse(fs.readFileSync(source.manifest, "utf8"));
  manifest.presets = [{ id: "explore", maxModelCalls: 12, maxModelAttempts: 15 }];
  manifest.scenarios = [{
    id: "legacy-explore", targetId: "game", mode: "explore", profile: "desktop",
    preset: "explore", goal: "Explore the game for problems",
  }];
  fs.writeFileSync(source.manifest, JSON.stringify(manifest));
  const service = new PlaytestService({ dataDir: path.join(dir, "data") });
  service.registerProject(source.manifest);
  const server = await startUiServer({ service, port: 0 });
  const browser = await chromium.launch({ headless: true, chromiumSandbox: process.env.GAMEPLAY_QA_CHROMIUM_NO_SANDBOX !== "1" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    await page.goto(server.url + "/#new");
    await visible(page, "#mode-cards input[value=explore]");
    await page.locator("#mode-cards input[value=explore]").check();
    expect(await page.locator("#planner-advanced").getAttribute("open")).not.toBeNull();
    expect(await page.locator("#playtime").inputValue()).toBe("15");
    expect(await page.locator('#playtime option[value="5"]').isDisabled()).toBe(true);
    expect(await page.locator("#start").isDisabled()).toBe(true);
    await page.locator("#planner-edit-guide").click();
    await page.waitForURL(url => url.hash === "#projects");
    const editor = page.locator("#paper-dialog textarea[name=gameGuide]");
    await editor.fill("Drag a block into the matching gate. Finish every gate and press Next Level.");
    await page.locator("#paper-dialog button[type=submit]").click();
    await expect.poll(async () => (await page.request.get(server.url + "/api/projects/gate-workshop").then(r => r.json())).gameGuide)
      .toContain("Next Level");
    await page.goto(server.url + "/#new");
    await visible(page, "#mode-cards input[value=explore]");
    await page.locator("#mode-cards input[value=explore]").check();
    expect(await page.locator("#analysis").count()).toBe(0);
    await page.locator("#extra-instruction").fill("Prioritize level transitions.");
    expect(await page.locator("#preset").inputValue()).toBe("explore");
    expect(await page.locator("#summary-limits").textContent()).toContain("12");
    await page.locator("#playtime").selectOption("60");
    expect(await page.locator("#summary-limits").textContent()).toContain("12");
    await page.locator("#preset").selectOption("local-qa");
    expect(await page.locator("#summary-limits").textContent()).toContain("1000");
    await page.locator("#start").click();
    await page.waitForURL(url => url.hash.startsWith("#batch/"));
    const id = decodeURIComponent(new URL(page.url()).hash.split("/")[1]!);
    const [run] = service.getBatchSummary(id).runs;
    expect(service.store.getRunSnapshot(run!.runId)?.preset).toMatchObject({
      id: "local-qa", maxWallMs: 3_600_000, maxModelCalls: 1000, maxModelAttempts: 3000,
    });
    expect(service.store.getRunSnapshot(run!.runId)).toMatchObject({
      gameGuide: expect.stringContaining("Next Level"), extraInstruction: "Prioritize level transitions.",
    });
    expect(service.loadProject("gate-workshop").parsed.presets.get("explore")).toMatchObject({
      maxModelCalls: 12, maxModelAttempts: 15,
    });
    expect(JSON.parse(fs.readFileSync(source.manifest, "utf8"))).toEqual(manifest);
    await page.goto(server.url + "/#new");
    await visible(page, "#mode-cards input[value=explore]");
    await page.locator("#mode-cards input[value=explore]").check();
    if ((await page.locator("#planner-advanced").getAttribute("open")) === null) {
      await page.locator("#planner-advanced summary").click();
    }
    await page.locator("#preset").selectOption("local-qa-learning");
    expect(await page.locator("#summary-limits").textContent()).toMatch(/LEARNING|ÖĞRENME/);
    await page.locator("#start").click();
    await page.waitForURL(url => url.hash.startsWith("#batch/"));
    const learningId = decodeURIComponent(new URL(page.url()).hash.split("/")[1]!);
    const [learningRun] = service.getBatchSummary(learningId).runs;
    expect(service.store.getRunSnapshot(learningRun!.runId)?.preset.pauseGameClockDuringDecision).toBe(true);
    await visible(page, "#desk-active .desk-device-row");
    expect(await page.locator("#desk-active").textContent()).toMatch(/LEARNING|ÖĞRENME/);
  } finally {
    await browser.close();
    await server.close();
    service.close();
    removeDir(dir);
  }
}, 45000);

it("uses source-derived map data only after the explicit Paper planner opt-in",async()=>{
  const dir=tempDir("gqa-paper-mapping-");
  const source=fixture(dir);
  const raw=JSON.parse(fs.readFileSync(source.manifest,"utf8"));
  raw.gameGuide="Use the visible browser controls to complete the gate.";
  raw.presets=[{id:"mapping-explore",maxModelCalls:10}];
  raw.scenarios.push({id:"explore",targetId:"game",mode:"explore",profile:"desktop",preset:"mapping-explore",goal:"Explore the game"});
  fs.writeFileSync(source.manifest,JSON.stringify(raw));
  const service=new PlaytestService({dataDir:path.join(dir,"data")});
  service.registerProject(source.manifest);
  const build=service.recordInitialBuild("gate-workshop",source.v1,"index.html");
  const map=path.join(dir,"private-map.json");
  fs.writeFileSync(map,JSON.stringify({
    schemaVersion:"1.0",gameId:"gate-workshop",buildDigest:build!.digest,rulesetVersion:"v1",
    controls:{move:"drag"},
    rules:[{id:"slide",type:"translation",directions:["right"],blockedBy:["board_void","occupied","solid"]}],
    levels:[{id:"L1",topology:{kind:"masked_grid",rows:1,cols:1,mask:["1"]},goal:{type:"all_pieces_exited"},
      gates:[{id:"red-out",boundaryCells:[[0,0]],outward:"right",accepts:{all:[{op:"color_eq",value:"red"}]}}]}],
  }));
  const server=await startUiServer({service,port:0});
  const browser=await chromium.launch({headless:true,chromiumSandbox:process.env.GAMEPLAY_QA_CHROMIUM_NO_SANDBOX!=="1"});
  try {
    const page=await browser.newPage({viewport:{width:1200,height:900}});
    const errors:string[]=[];
    page.on("pageerror",(err)=>errors.push(err.message));
    await page.goto(server.url+"/#new");
    await page.locator("#language").selectOption("en");
    await page.waitForFunction(()=>document.documentElement.lang==="en");
    await page.locator("#mode-cards input[value=explore]").check();
    await page.locator("#learning-engine-field > summary").click();
    const consent=page.locator("#learning-source-map");
    expect(await consent.isChecked()).toBe(false);
    await page.locator("#learning-map-file").setInputFiles(map);
    await page.locator("#learning-map-import").click();
    await expect.poll(()=>page.locator("#learning-map-result").textContent()).toMatch(/requires source-assisted map opt-in/i);
    expect(await consent.isChecked()).toBe(false);
    await page.locator("#learning-mode").selectOption("auto");
    await consent.check();
    await expect.poll(()=>page.locator("#learning-map-result").textContent()).not.toMatch(/requires source-assisted map opt-in/i);
    await page.locator("#start").click();
    await page.waitForURL(url=>url.hash.startsWith("#batch/"));
    const id=decodeURIComponent(new URL(page.url()).hash.split("/")[1]!);
    const batch=service.getBatchSummary(id);
    expect(batch.runs).toHaveLength(1);
    expect(service.store.getRunSnapshot(batch.runs[0]!.runId)).toMatchObject({
      scenario:{observationMode:"visual-only"},intelligence:{mode:"auto",allowSourceMap:true},
    });
    expect(errors).toEqual([]);
  }finally{await browser.close();await server.close();service.close();removeDir(dir);}
},45_000);
