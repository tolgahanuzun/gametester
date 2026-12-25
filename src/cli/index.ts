#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import YAML from "yaml";
import { z } from "zod";
import { GameMapSchema } from "../intelligence/map/index.js";
import { IntelligenceOptionsSchema } from "../intelligence/runtime.js";
import {
  ManifestValidationError,
  validateManifestFiles,
  validateManifestObject,
  type ManifestValidationIssue,
} from "../contracts/manifest.js";
import { isTerminalState } from "../contracts/run.js";
import { startMcpServer } from "../mcp/server.js";
import { TOOL_VERSION } from "../report/exporter.js";
import { PlaytestService } from "../runner/service.js";
import { startWorker } from "../runner/worker.js";
import { startUiServer } from "../ui/server.js";

const program = new Command();
program
  .name("gameplay-qa")
  .description("AI Game Playtest — browser gameplay QA runner (CLI + stdio MCP)")
  .version(TOOL_VERSION)
  .option("--data-dir <dir>", "Data directory (default ./.gameplay-qa or GAMEPLAY_QA_DATA_DIR)");

function dataDir(): string | undefined {
  const opts = program.opts<{ dataDir?: string }>();
  return opts.dataDir;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`error: ${msg}\n`);
  process.exitCode = 1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const projectCmd = program.command("project").description("Validate and register project manifests");

projectCmd
  .command("validate <file>")
  .description("Validate a gameplay-qa.yaml manifest (schema, references, files)")
  .action((file: string) => {
    const abs = path.resolve(file);
    const issues: ManifestValidationIssue[] = [];
    try {
      if (!fs.existsSync(abs)) {
        issues.push({ path: "<file>", message: `manifest not found: ${abs}` });
      } else {
        const text = fs.readFileSync(abs, "utf-8");
        let raw: unknown;
        try {
          raw = YAML.parse(text);
        } catch (e) {
          issues.push({ path: "<yaml>", message: e instanceof Error ? e.message : String(e) });
          raw = undefined;
        }
        if (raw !== undefined) {
          const parsed = validateManifestObject(raw);
          issues.push(...validateManifestFiles(parsed.manifest, path.dirname(abs)));
          if (issues.length === 0) {
            printJson({
              valid: true,
              projectId: parsed.manifest.projectId,
              name: parsed.manifest.name,
              targets: [...parsed.targets.keys()],
              scenarios: [...parsed.scenarios.keys()],
              profiles: [...parsed.profiles.keys()],
              presets: [...parsed.presets.keys()],
            });
            return;
          }
        }
      }
    } catch (err) {
      if (err instanceof ManifestValidationError) {
        issues.push(...err.issues);
      } else {
        issues.push({ path: "<root>", message: err instanceof Error ? err.message : String(err) });
      }
    }
    printJson({ valid: false, errors: issues });
    process.exitCode = 1;
  });

projectCmd
  .command("register <file>")
  .description("Validate and register a manifest into the local registry")
  .action((file: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const reg = service.registerProject(file);
      printJson({ registered: true, projectId: reg.projectId, name: reg.name, registryPath: reg.path });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

projectCmd
  .command("list")
  .description("List registered projects")
  .action(() => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      printJson({ projects: service.listProjects() });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

const mapCmd=program.command("mapping").description("Private GameTester Learning Engine mappings and evidence");
function mappingScope(command: Command) {
  return command.requiredOption("--project <id>","Registered project").requiredOption("--scenario <id>","Exploration scenario")
    .option("--build-version <n>","Target a recorded static build");
}
function mappingService(fn:(service:PlaytestService)=>unknown):void {
  const service=new PlaytestService({dataDir:dataDir()});
  try { printJson(fn(service)); } catch (err) { fail(err); } finally { service.close(); }
}
mapCmd.command("schema").description("Print JSON Schema for a private GML v1 map").action(()=>printJson(z.toJSONSchema(GameMapSchema,{io:"input"})));
mappingScope(mapCmd.command("import <file>").description("Validate and activate private JSON"))
  .action((file,opts)=>mappingService((s)=>s.importGameMap(opts.project,opts.scenario,JSON.parse(fs.readFileSync(file,"utf8")),
    opts.buildVersion===undefined?undefined:Number(opts.buildVersion))));
mappingScope(mapCmd.command("status").description("Show active map and knowledge revision"))
  .action((opts)=>mappingService((s)=>s.getGameMap(opts.project,opts.scenario,opts.buildVersion===undefined?undefined:Number(opts.buildVersion))));
mappingScope(mapCmd.command("history").description("Inspect immutable learning revisions and evidence").option("--revision <n>","Inspect a particular revision"))
  .action((opts)=>mappingService((s)=>s.inspectKnowledge(opts.project,opts.scenario,opts.buildVersion===undefined?undefined:Number(opts.buildVersion),
    opts.revision===undefined?undefined:Number(opts.revision))));
mappingScope(mapCmd.command("activate <revision>").description("Select a knowledge revision for future runs"))
  .action((revision,opts)=>mappingService((s)=>s.activateKnowledge(opts.project,opts.scenario,Number(revision),
    opts.buildVersion===undefined?undefined:Number(opts.buildVersion))));
mapCmd.command("query <runId> <observationId>").description("Read only the candidates on the current observation")
  .action((runId,observationId)=>mappingService((s)=>s.queryRunMap(runId,observationId)));
mapCmd.command("learning <runId>").description("Show the durable post-run learning result").option("--evidence","Include private structured state evidence and unverified hypotheses")
  .action((runId,opts)=>mappingService((s)=>s.getLearningReport(runId,Boolean(opts.evidence))));
mapCmd.command("branches <batchId>").description("Show isolated branches and verified winner")
  .action((batchId)=>mappingService((s)=>s.getIntelligenceBatch(batchId)));
mapCmd.command("cancel <batchId>").description("Cancel branches of this Learning Engine batch")
  .action((batchId)=>mappingService((s)=>s.cancelIntelligenceBatch(batchId)));

program
  .command("run")
  .description("Queue a playtest run (executed by a worker)")
  .option("--manifest <file>", "Manifest file (auto-registers)")
  .option("--project <projectId>", "Registered project id")
  .requiredOption("--scenario <scenarioId>", "Scenario id")
  .option("--profile <profileId>", "Override profile")
  .option("--preset <presetId>", "Override preset")
  .option("--idempotency-key <key>", "Idempotency key")
  .option("--intelligence <mode>", "Opt-in game map lookup: assist or auto")
  .option("--branches <count>", "Independent same-profile learning branches (1–3)")
  .option("--checkpoint <runId>", "Continue a verified compatible local checkpoint")
  .option("--level-race","Stop at a verified mapped level completion")
  .option("--source-map","Opt in to the supplied source-derived map for this run only")
  .option("--no-learn", "Do not enqueue post-session learning")
  .option("--wait", "Wait for the run to reach a terminal state")
  .option("--wait-timeout-ms <ms>", "Wait timeout", "180000")
  .action(async (opts) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const intelligence=opts.intelligence || opts.branches || opts.checkpoint || opts.levelRace || opts.sourceMap || opts.learn===false
        ? IntelligenceOptionsSchema.parse({mode:opts.intelligence,branches:opts.branches===undefined?undefined:Number(opts.branches),
          checkpointRunId:opts.checkpoint,learn:opts.learn,levelGoal:Boolean(opts.levelRace),allowSourceMap:Boolean(opts.sourceMap)}) : undefined;
      const result = service.startRunBatch({
        projectId: opts.project,
        manifestPath: opts.manifest,
        scenarioId: opts.scenario,
        profileId: opts.profile,
        presetId: opts.preset,
        idempotencyKey: opts.idempotencyKey ?? null,
        intelligence,
      }, { guidedStart: true });
      const first=result.runs[0]!;
      if (!service.store.hasLiveWorker()) {
        process.stderr.write("warning: no live worker registered; run stays queued until `gameplay-qa worker start`\n");
      }
      if (!opts.wait) {
        printJson({
          runId: first.runId,
          batchId: result.batchId,
          state: first.state,
          ...(result.runs.length>1 ? {runIds:result.runs.map(run=>run.runId)} : {}),
          created: result.created,
        });
        return;
      }
      const timeoutMs = Math.max(1000, Number(opts.waitTimeoutMs) || 180000);
      const deadline = Date.now() + timeoutMs;
      if (result.runs.length>1) {
        while (service.getIntelligenceBatch(result.batchId).branches.some((r)=>!isTerminalState(r.state))) {
          if (Date.now()>deadline) throw new Error(`Timed out waiting for learning batch ${result.batchId}`);
          await sleep(200);
        }
        printJson(service.getIntelligenceBatch(result.batchId));
        return;
      }
      let run = service.getRun(first.runId);
      while (!isTerminalState(run.state)) {
        if (Date.now() > deadline) {
          fail(new Error(`Timed out waiting for run ${run.runId} (state=${run.state})`));
          return;
        }
        await sleep(200);
        run = service.getRun(first.runId);
      }
      printJson({
        runId: run.runId,
        batchId: result.batchId,
        state: run.state,
        verdict: run.verdict,
        stopReason: run.stopReason,
        goalVerification: run.goalVerification ?? null,
        created: result.created,
        findingsCount: service.store.countFindings(run.runId),
      });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("status <runId>")
  .description("Show run status")
  .action((runId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const run = service.getRun(runId);
      printJson({
        run,
        findingsCount: service.store.countFindings(runId),
        artifacts: service.store.listArtifacts(runId).map((a) => ({
          artifactId: a.artifactId,
          kind: a.kind,
          mime: a.mime,
          bytes: a.bytes,
        })),
      });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("cancel <runId>")
  .description("Request cancellation of a run (idempotent)")
  .action((runId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const result = service.cancelRun(runId);
      printJson({
        runId: result.run.runId,
        state: result.run.state,
        alreadyTerminal: result.alreadyTerminal,
      });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("report <runId>")
  .description("Print the markdown report for a run")
  .action((runId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const md = service.ensureRunReport(runId);
      process.stdout.write(md.endsWith("\n") ? md : `${md}\n`);
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("export <runId>")
  .description("Export a terminal run as a shareable ZIP")
  .option("--output <path>", "Output ZIP path (default dataDir/exports/<runId>.zip)")
  .action(async (runId: string, opts) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const exported = await service.exportReport(runId, opts.output);
      printJson({
        runId: exported.runId,
        zipPath: exported.zipPath,
        zipBytes: exported.zipBytes,
        zipSha256: exported.zipSha256,
        artifactId: exported.artifact.artifactId,
      });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("batch <batchId>")
  .description("Show unified batch summary across all runs")
  .action((batchId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      printJson(service.getBatchSummary(batchId));
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("batch-rerun-failed <batchId>")
  .description("Re-queue only failed/non-passed runs from a batch")
  .action((batchId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      printJson(service.rerunFailedInBatch(batchId));
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("batch-report <batchId>")
  .description("Print the unified Markdown report for a batch")
  .action((batchId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      const report = service.exportBatchMarkdown(batchId);
      process.stdout.write(report.markdown);
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("route-export <runId>")
  .description("Export a recorded run's successful actions as a RouteSchema JSON")
  .action((runId: string) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      printJson(service.exportRunAsRoute(runId));
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("coverage <projectId>")
  .description("List persisted build-aware coverage records for a project")
  .option("--build-digest <digest>", "Filter by build digest")
  .action((projectId: string, opts: { buildDigest?: string }) => {
    const service = new PlaytestService({ dataDir: dataDir() });
    try {
      printJson({ records: service.store.listCoverageRecords(projectId, opts.buildDigest) });
    } catch (err) {
      fail(err);
    } finally {
      service.close();
    }
  });

program
  .command("worker")
  .description("Manage the durable worker")
  .command("start")
  .description("Start the durable worker loop")
  .option("--once", "Process at most one queued run then exit", false)
  .option("--poll-ms <ms>", "Poll interval", "250")
  .option("--lease-ttl-ms <ms>", "Lease TTL", "5000")
  .option("--concurrency <n>", "Bounded parallel runs (1-4, default 1)", "1")
  .option("--shutdown-grace-ms <ms>", "Grace period before cancelling active runs on shutdown", "10000")
  .option("--headed", "Run Chromium headed (debug)", false)
  .action(async (opts) => {
    const handle = startWorker({
      dataDir: dataDir(),
      once: opts.once === true,
      pollMs: Number(opts.pollMs) || 250,
      leaseTtlMs: Number(opts.leaseTtlMs) || 5000,
      concurrency: Number(opts.concurrency) || 1,
      shutdownGraceMs: Number(opts.shutdownGraceMs) || 10000,
      headless: !opts.headed,
      log: (line) => process.stderr.write(`[worker] ${line}\n`),
    });
    process.stderr.write(`[worker] started ${handle.workerId}\n`);
    let signals = 0;
    const stop = () => {
      signals++;
      if (signals === 1) {
        process.stderr.write(`[worker] drain grace ${Number(opts.shutdownGraceMs) || 10000}ms; send signal again to cancel active runs immediately\n`);
        void handle.stop();
        return;
      }
      process.stderr.write("[worker] second signal: cancelling active runs and finalizing evidence\n");
      handle.cancelActive();
      void handle.stop({ immediate: true });
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    if (process.platform === "win32") process.on("SIGBREAK", stop);
    await handle.done;
    process.stderr.write("[worker] stopped\n");
  });

program
  .command("ui")
  .description("Start the local Web UI (127.0.0.1 by default, or LAN with --allow-lan)")
  .option("--port <port>", "Port (0 = ephemeral)", "4317")
  .option("--host <host>", "Bind host (127.0.0.1, or 0.0.0.0 / private IPv4 with --allow-lan)")
  .option("--allow-lan", "Allow access from the local network (binds 0.0.0.0 by default)", false)
  .option("--with-worker", "Also start the playtest worker in the same process", false)
  .option("--concurrency <n>", "Bounded parallel runs when --with-worker is enabled (1-4, default 1)", "1")
  .option("--shutdown-grace-ms <ms>", "Grace period before cancelling active runs on shutdown", "10000")
  .action(async (opts) => {
    const port = Number(opts.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      fail(new Error(`Invalid port: ${opts.port}`));
      return;
    }
    const allowLan = opts.allowLan === true;
    const host = opts.host ?? (allowLan ? "0.0.0.0" : "127.0.0.1");
    const withWorker = opts.withWorker === true;
    try {
      const worker = withWorker
        ? startWorker({
            dataDir: dataDir(),
            once: false,
            pollMs: 250,
            leaseTtlMs: 5000,
            concurrency: Number(opts.concurrency) || 1,
            shutdownGraceMs: Number(opts.shutdownGraceMs) || 10000,
            headless: true,
            log: (line) => process.stderr.write(`[worker] ${line}\n`),
          })
        : null;
      if (worker) {
        process.stderr.write(`[worker] started ${worker.workerId}\n`);
      }
      const handle = await startUiServer({ dataDir: dataDir(), port, host, allowLan });
      printJson({
        url: handle.url,
        lanUrls: handle.lanUrls,
        host: handle.host,
        port: handle.port,
        ...(worker ? { workerId: worker.workerId } : {}),
      });
      if (allowLan) {
        process.stderr.write(`[ui] listening on ${handle.url} (LAN enabled)\n`);
        for (const lanUrl of handle.lanUrls) {
          process.stderr.write(`[ui] LAN URL: ${lanUrl}\n`);
        }
      } else {
        process.stderr.write(`[ui] listening on ${handle.url} (127.0.0.1 only)\n`);
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      let closing = false;
      let signals = 0;
      const stop = () => {
        signals++;
        if (closing) {
          if (signals >= 2 && worker) {
            process.stderr.write("[ui] second signal: cancelling active runs\n");
            worker.cancelActive();
            void worker.stop({ immediate: true });
          }
          return;
        }
        closing = true;
        process.stderr.write("[ui] shutting down (draining worker; send signal again to cancel active runs)\n");
        void Promise.all([
          handle.close(),
          worker ? worker.stop() : Promise.resolve(),
        ]).finally(() => resolve());
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      if (process.platform === "win32") process.on("SIGBREAK", stop);
      await promise;
    } catch (err) {
      fail(err);
    }
  });

program
  .command("mcp")
  .description("Start the stdio MCP server (stdout = JSON-RPC only)")
  .option("--transport <transport>", "Transport (only stdio)", "stdio")
  .action(async (opts) => {
    if (opts.transport !== "stdio") {
      fail(new Error(`Unsupported MCP transport: ${opts.transport} (only stdio)`));
      return;
    }
    try {
      await startMcpServer({ dataDir: dataDir() });
    } catch (err) {
      fail(err);
    }
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  fail(err);
});
