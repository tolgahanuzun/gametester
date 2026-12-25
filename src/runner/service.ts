import { readMapAdvisory } from "../intelligence/latest.js";
import { readCheckpoint } from "../intelligence/checkpoint.js";
import type { GameMap } from "../intelligence/map/index.js";
import { readGameMap, saveGameMap } from "../intelligence/registry.js";
import { IntelligenceOptionsSchema, type IntelligenceOptions, type FrozenIntelligence } from "../intelligence/runtime.js";
import { LearningStore, inspectVisionCandidates } from "../intelligence/learning/index.js";
import { scalePreset } from "../contracts/playtime.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import YAML from "yaml";
import {
  BUILTIN_PRESETS,
  BUILTIN_PROFILES,
  IdSchema,
  GameGuideSchema,
  RouteSchema,
  RouteStepSchema,
  formatManifestForRegistry,
  validateManifestFiles,
  validateManifestObject,
  type Manifest,
  type ParsedManifest,
  type Preset,
  type Profile,
  type RouteStartState,
  type RouteStep,
  type RouteSessionClock,
  type Target,
} from "../contracts/manifest.js";
import type { FrozenModelConfig, RunSnapshot } from "../contracts/snapshot.js";
import {
  ConflictError,
  ForbiddenError,
  InvalidInputError,
  UnknownTargetError,
  WorkerUnavailableError,
} from "../contracts/errors.js";
import type { Finding } from "../contracts/finding.js";
import type { Run } from "../contracts/run.js";
import { isTerminalState } from "../contracts/run.js";
import { packageRun } from "../evidence/packager.js";
import { readTimelineEvents, readTimelineEventsLenient } from "../evidence/recorder.js";
import { hammingDistance } from "../evidence/screenshots.js";
import type { TimelineEvent } from "../contracts/timeline.js";
import { sha256Buffer, writeFileAtomic, writeRunExports, TOOL_VERSION } from "../report/exporter.js";
import type { ReportMetrics } from "../report/markdown.js";
import {
  ARTIFACT_ID_PATTERN,
  RUN_ID_PATTERN,
  assertValidArtifactId,
  assertValidRunId,
  safeRealPath,
} from "../security/paths.js";
import { freezeHelperConfig, freezeModelConfig, frozenConfigFromSnapshot, FrozenConfigError } from "../security/frozen-model-config.js";
import { evaluateAnalysisCache, readAnalysisCache } from "../security/analysis-cache.js";
import { redactUrl } from "../security/redaction.js";
import { computeBuildManifest } from "../target/static-server.js";
import { RunStore, RunNotFoundError, type ArtifactRecord } from "./store.js";

export interface ServiceOptions {
  dataDir?: string;
  dbPath?: string;
}

export interface ProjectSummary {
  projectId: string;
  name: string;
  targetCount: number;
  scenarioCount: number;
}

export interface StartRunInput {
  goal?: string;
  extraInstruction?: string;
  durationMinutes?: number;
  intelligence?: IntelligenceOptions;
  projectId?: string;
  manifestPath?: string;
  scenarioId: string;
  profileId?: string;
  /** Run the same scenario on several profiles under one batchId (e.g. desktop + mobile). */
  profileIds?: string[];
  presetId?: string;
  /** A recorded version for the project’s primary static target. */
  buildVersion?: number;
  idempotencyKey?: string | null;
  resumeFromRunId?: string;
}

export interface StartRunResult {
  run: Run;
  batchId: string;
  created: boolean;
}

export interface StartRunBatchResult {
  runs: Run[];
  batchId: string;
  created: boolean;
}

export interface ProjectBuild {
  version: number;
  label: string;
  dir: string;
  entry: string;
  digest: string;
  createdAt: string;
}

export interface ArtifactPreview {
  type: "text" | "image" | "none";
  text?: string;
  dataUri?: string;
  truncated?: boolean;
}

export interface ArtifactView {
  artifactId: string;
  runId: string;
  kind: string;
  relPath: string;
  mime: string;
  bytes: number;
  sha256: string;
  uri: string;
  preview: ArtifactPreview;
}

export interface ExportReportResult {
  runId: string;
  reportMarkdown: string;
  zipPath: string;
  zipBytes: number;
  zipSha256: string;
  artifact: ArtifactRecord;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

function mapIsObservedOnly(map:GameMap):boolean {
  return map.levels.every((level)=>level.provenance?.kind==="observed" && level.gates.every((gate)=>gate.provenance?.kind==="observed"))
    && map.rules.every((rule)=>rule.provenance?.kind==="observed")
    && map.visualLexicon.every((entry)=>entry.provenance?.kind==="observed");
}

export function defaultDataDir(): string {
  return process.env.GAMEPLAY_QA_DATA_DIR
    ? path.resolve(process.env.GAMEPLAY_QA_DATA_DIR)
    : path.resolve(process.cwd(), ".gameplay-qa");
}

/**
 * Shared domain service used by both CLI and MCP. Owns the project registry
 * (validated manifest copies), run queue access, reports, artifacts and ZIP
 * export. Never executes browser work in-process.
 */
export class PlaytestService {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly projectsDir: string;
  readonly runsDir: string;
  readonly exportsDir: string;
  readonly buildsDir: string;
  readonly archivesDir: string;
  readonly store: RunStore;

  constructor(options: ServiceOptions = {}) {
    this.dataDir = path.resolve(options.dataDir ?? defaultDataDir());
    this.dbPath = options.dbPath ?? path.join(this.dataDir, "qa.sqlite");
    this.projectsDir = path.join(this.dataDir, "projects");
    this.runsDir = path.join(this.dataDir, "runs");
    this.exportsDir = path.join(this.dataDir, "exports");
    this.buildsDir = path.join(this.dataDir, "builds");
    this.archivesDir = path.join(this.dataDir, "archives");
    fs.mkdirSync(this.projectsDir, { recursive: true });
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(this.exportsDir, { recursive: true });
    fs.mkdirSync(this.buildsDir, { recursive: true });
    this.store = new RunStore(this.dbPath);
  }

  close(): void {
    this.store.close();
  }

  runDir(runId: string): string {
    assertValidRunId(runId);
    return path.join(this.runsDir, runId);
  }

  private registryPath(projectId: string): string {
    if (!IdSchema.safeParse(projectId).success) {
      throw new InvalidInputError(`Invalid projectId: ${projectId}`);
    }
    return path.join(this.projectsDir, `${projectId}.yaml`);
  }

  registerProject(manifestPath: string): { projectId: string; name: string; path: string; parsed: ParsedManifest } {
    const absPath = path.resolve(manifestPath);
    if (!fs.existsSync(absPath)) throw new InvalidInputError(`Manifest not found: ${absPath}`);
    const text = fs.readFileSync(absPath, "utf-8");
    let raw: unknown;
    try {
      raw = YAML.parse(text);
    } catch (e) {
      throw new InvalidInputError(`Manifest YAML parse error: ${e instanceof Error ? e.message : String(e)}`);
    }
    const parsed = validateManifestObject(raw);
    const baseDir = path.dirname(absPath);
    const fileIssues = validateManifestFiles(parsed.manifest, baseDir);
    if (fileIssues.length > 0) {
      throw new InvalidInputError(
        `Manifest file validation failed: ${fileIssues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      );
    }
    const registryManifest = formatManifestForRegistry(parsed.manifest, baseDir);
    const regPath = this.registryPath(registryManifest.projectId);
    writeFileAtomic(regPath, YAML.stringify(registryManifest));
    return { projectId: registryManifest.projectId, name: registryManifest.name, path: regPath, parsed };
  }

  analysisPath(projectId: string): string {
    return path.join(this.projectsDir, IdSchema.parse(projectId) + ".analysis.json");
  }

  private buildsRegistryPath(projectId: string): string {
    return path.join(this.projectsDir, IdSchema.parse(projectId) + ".builds.json");
  }

  listBuilds(projectId: string): ProjectBuild[] {
    this.registryPath(projectId);
    try {
      const raw = JSON.parse(fs.readFileSync(this.buildsRegistryPath(projectId), "utf-8")) as unknown;
      return Array.isArray(raw)
        ? raw.filter((b): b is ProjectBuild => !!b && typeof b === "object" &&
            typeof (b as ProjectBuild).version === "number" && typeof (b as ProjectBuild).dir === "string")
        : [];
    } catch {
      return [];
    }
  }

  private recordBuild(projectId: string, build: ProjectBuild): void {
    const builds = this.listBuilds(projectId).filter((b) => b.version !== build.version);
    builds.push(build);
    builds.sort((a, b) => a.version - b.version);
    writeFileAtomic(this.buildsRegistryPath(projectId), JSON.stringify(builds, null, 2));
  }

  /**
   * Add a versioned build to an existing project. The source directory is
   * copied under builds/<projectId>/vN and the project manifest is repointed
   * there; previous build directories and existing run snapshots stay intact.
   */
  addProjectBuild(
    projectId: string,
    sourceDir: string,
    options: { entry?: string; label?: string } = {},
  ): ProjectBuild {
    const { parsed, baseDir } = this.loadProject(projectId);
    const manifest = parsed.manifest;
    const target = manifest.targets[0];
    if (!target || target.type !== "static-dir") {
      throw new InvalidInputError("Build versions are only supported for static-dir targets");
    }
    const resolvedSource = path.resolve(baseDir, sourceDir);
    if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isDirectory()) {
      throw new InvalidInputError(`Build folder not found: ${resolvedSource}`);
    }
    const builds = this.listBuilds(projectId);
    const version = builds.reduce((max, b) => Math.max(max, b.version), 0) + 1;
    const destDir = path.join(this.buildsDir, projectId, `v${version}`);
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(resolvedSource, destDir, { recursive: true });
    const entry = options.entry || target.entry || "index.html";
    const digest = computeBuildManifest(destDir).digest;
    const build: ProjectBuild = {
      version,
      label: options.label?.trim() || `v${version}`,
      dir: destDir,
      entry,
      digest,
      createdAt: new Date().toISOString(),
    };
    this.recordBuild(projectId, build);
    // Repoint only the registry manifest; runs already captured keep their snapshot target.
    const updatedManifest = {
      ...manifest,
      targets: manifest.targets.map((t) =>
        t.id === target.id && t.type === "static-dir" ? { ...t, dir: destDir, entry } : t,
      ),
    };
    const regPath = this.registryPath(projectId);
    writeFileAtomic(regPath, YAML.stringify(updatedManifest));
    return build;
  }

  /** Record an existing directory as build v1 (used for direct static-dir imports). */
  recordInitialBuild(projectId: string, dir: string, entry: string): ProjectBuild {
    const builds = this.listBuilds(projectId);
    if (builds.length > 0) return builds[builds.length - 1]!;
    const resolved = path.resolve(dir);
    const build: ProjectBuild = {
      version: 1,
      label: "v1",
      dir: resolved,
      entry,
      digest: computeBuildManifest(resolved).digest,
      createdAt: new Date().toISOString(),
    };
    this.recordBuild(projectId, build);
    return build;
  }

  /** Archive a project (default non-destructive action): keeps runs and builds. */
  archiveProject(projectId: string): { archived: true; projectId: string; archiveDir: string } {
    const regPath = this.registryPath(projectId);
    if (!fs.existsSync(regPath)) {
      throw new UnknownTargetError(`Unknown project: ${projectId}`);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const archiveDir = path.join(this.archivesDir, "projects", `${projectId}-${stamp}`);
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.renameSync(regPath, path.join(archiveDir, `${projectId}.yaml`));
    const analysis = this.analysisPath(projectId);
    if (fs.existsSync(analysis)) fs.renameSync(analysis, path.join(archiveDir, `${projectId}.analysis.json`));
    const builds = this.buildsRegistryPath(projectId);
    if (fs.existsSync(builds)) fs.renameSync(builds, path.join(archiveDir, `${projectId}.builds.json`));
    const generatedManifest = path.join(this.dataDir, "manifests", `${projectId}.yaml`);
    if (fs.existsSync(generatedManifest)) fs.renameSync(generatedManifest, path.join(archiveDir, `${projectId}.manifest.yaml`));
    return { archived: true, projectId, archiveDir };
  }

  /** Permanently delete a project's registry, analysis and versioned builds. Runs are kept. */
  deleteProject(projectId: string): { deleted: true; projectId: string } {
    const regPath = this.registryPath(projectId);
    if (!fs.existsSync(regPath)) {
      throw new UnknownTargetError(`Unknown project: ${projectId}`);
    }
    fs.rmSync(regPath, { force: true });
    fs.rmSync(this.analysisPath(projectId), { force: true });
    fs.rmSync(path.join(this.projectsDir, `${IdSchema.parse(projectId)}.analysis-cache.json`), { force: true });
    fs.rmSync(this.buildsRegistryPath(projectId), { force: true });
    const generatedManifest = path.join(this.dataDir, "manifests", `${projectId}.yaml`);
    if (fs.existsSync(generatedManifest)) {
      fs.rmSync(generatedManifest, { force: true });
    }
    const projectBuilds = path.join(this.buildsDir, IdSchema.parse(projectId));
    if (fs.existsSync(projectBuilds)) fs.rmSync(projectBuilds, { recursive: true, force: true });
    return { deleted: true, projectId };
  }

  listProjects(): ProjectSummary[] {
    const out: ProjectSummary[] = [];
    for (const file of fs.readdirSync(this.projectsDir)) {
      if (!file.endsWith(".yaml") && !file.endsWith(".yml")) continue;
      try {
        const text = fs.readFileSync(path.join(this.projectsDir, file), "utf-8");
        const parsed = validateManifestObject(YAML.parse(text));
        out.push({
          projectId: parsed.manifest.projectId,
          name: parsed.manifest.name,
          targetCount: parsed.manifest.targets.length,
          scenarioCount: parsed.manifest.scenarios.length,
        });
      } catch {
        /* skip invalid registry entries */
      }
    }
    out.sort((a, b) => a.projectId.localeCompare(b.projectId));
    return out;
  }

  loadProject(projectId: string): { parsed: ParsedManifest; manifestPath: string; baseDir: string } {
    const manifestPath = this.registryPath(projectId);
    if (!fs.existsSync(manifestPath)) {
      throw new UnknownTargetError(`Unknown project: ${projectId}`);
    }
    const text = fs.readFileSync(manifestPath, "utf-8");
    const parsed = validateManifestObject(YAML.parse(text));
    return { parsed, manifestPath, baseDir: this.projectsDir };
  }

  saveGameGuide(projectId: string, input: string): { gameGuide: string | null } {
    const { parsed, manifestPath } = this.loadProject(projectId);
    const gameGuide = input.trim() ? GameGuideSchema.parse(input) : undefined;
    writeFileAtomic(manifestPath, YAML.stringify({ ...parsed.manifest, gameGuide }));
    return { gameGuide: gameGuide ?? null };
  }

  describeProject(projectId: string): Record<string, unknown> {
    const { parsed } = this.loadProject(projectId);
    const { manifest, profiles, presets } = parsed;
    const sanitizeTarget = (t: Manifest["targets"][number]) => {
      if (t.type === "static-dir") return { ...t, dir: path.basename(t.dir) };
      return { ...t, url: redactUrl(t.url), allowedOrigins: t.type === "https-url" ? t.allowedOrigins : undefined };
    };
    return {
      projectId: manifest.projectId,
      name: manifest.name,
      gameGuide: manifest.gameGuide ?? null,
      targets: manifest.targets.map(sanitizeTarget),
      scenarios: manifest.scenarios.map((s) => ({
        id: s.id,
        targetId: s.targetId,
        mode: s.mode,
        profile: s.profile,
        preset: s.preset,
        goal: s.goal ?? null,
        allowReload: s.allowReload,
        routeConfigured: Boolean(s.route || s.steps?.length),
        terminalCheckConfigured: Boolean(s.terminalPostcondition),
      })),
      profiles: [...profiles.values()],
      presets: [...presets.values()],
      builds: this.listBuilds(manifest.projectId).map((b) => ({
        version: b.version,
        label: b.label,
        entry: b.entry,
        digest: b.digest,
        createdAt: b.createdAt,
      })),
      model: manifest.model ? { provider: manifest.model.provider, model: manifest.model.model ?? null, allowExternalModel: manifest.model.allowExternalModel } : null,
    };
  }

  private resolveManifestForStart(input: StartRunInput): { parsed: ParsedManifest; baseDir: string; manifestPath: string } {
    if (input.manifestPath) {
      const reg = this.registerProject(input.manifestPath);
      const loaded = this.loadProject(reg.projectId);
      return loaded;
    }
    if (input.projectId) return this.loadProject(input.projectId);
    throw new InvalidInputError("Either projectId or manifestPath is required");
  }

  startRun(input: StartRunInput, opts: { requireLiveWorker?: boolean; testPlan?: RunSnapshot["testPlan"]; guidedStart?: boolean } = {}): StartRunResult {
    const result = this.startRunBatch(input, opts);
    return { run: result.runs[0]!, batchId: result.batchId, created: result.created };
  }

  private mapTarget(projectId: string, scenarioId: string, buildVersion?: number) {
    const { parsed, baseDir } = this.resolveManifestForStart({ projectId, scenarioId });
    const scenario = parsed.scenarios.get(scenarioId);
    if (!scenario) throw new UnknownTargetError(`Unknown scenario: ${scenarioId}`);
    const target = parsed.targets.get(scenario.targetId)!;
    let digest: string | null = null;
    if (target.type === "static-dir") {
      const selected = buildVersion === undefined ? undefined : this.listBuilds(projectId).find((b)=>b.version===buildVersion);
      if (buildVersion !== undefined && (!selected || target.id !== parsed.manifest.targets[0]?.id)) {
        throw new InvalidInputError("Build version is not available for this target");
      }
      digest = computeBuildManifest(path.resolve(baseDir, selected?.dir ?? target.dir)).digest;
      if (selected && digest !== selected.digest) throw new ConflictError("Selected build content has changed");
    } else if (buildVersion !== undefined) throw new InvalidInputError("URL targets have no versioned static build");
    return { target, digest, scenario };
  }

  importGameMap(projectId: string, scenarioId: string, value: unknown, buildVersion?: number) {
    const { target,digest } = this.mapTarget(projectId, scenarioId, buildVersion);
    const { map, mapVersion } = saveGameMap(this.dataDir, projectId, target.id, digest, value);
    return { projectId, targetId: target.id, buildDigest:digest, mapVersion, gameId:map.gameId, levels:map.levels.length };
  }

  getGameMap(projectId: string, scenarioId: string, buildVersion?: number) {
    const { target,digest,scenario } = this.mapTarget(projectId, scenarioId, buildVersion);
    const version = readGameMap(this.dataDir,projectId,target.id,digest);
    if (!version) return null;
    const learning = new LearningStore(this.dataDir);
    try {
      const scope = { projectId,buildDigest:digest??"unversioned-url",mapVersion:version.mapVersion };
      const snapshot = learning.getSnapshot(scope);
      return { projectId,targetId:target.id,buildDigest:digest,mapVersion:version.mapVersion, gameId:version.map.gameId, levels:version.map.levels.length,
        revision:snapshot.revision, lessonCount:snapshot.lessons.length,
        requiresSourceMapOptIn:scenario.observationMode==="visual-only"&&!mapIsObservedOnly(version.map) };
    } finally { learning.close(); }
  }

  inspectKnowledge(projectId:string,scenarioId:string,buildVersion?:number, revision?:number) {
    const {target,digest}=this.mapTarget(projectId,scenarioId,buildVersion);
    const source=readGameMap(this.dataDir,projectId,target.id,digest);
    if (!source) return null;
    const learning=new LearningStore(this.dataDir);
    try {
      const scope={projectId,buildDigest:digest??"unversioned-url",mapVersion:source.mapVersion};
      return {snapshot:learning.getSnapshot(scope,revision),revisions:learning.listRevisions(scope)};
    } finally {learning.close();}
  }

  activateKnowledge(projectId:string,scenarioId:string,revision:number,buildVersion?:number) {
    const {target,digest}=this.mapTarget(projectId,scenarioId,buildVersion);
    const source=readGameMap(this.dataDir,projectId,target.id,digest);
    if (!source) throw new InvalidInputError("No active game map");
    if (!Number.isSafeInteger(revision)||revision<0) throw new InvalidInputError("Invalid knowledge revision");
    const learning=new LearningStore(this.dataDir);
    try { return learning.activateRevision({projectId,buildDigest:digest??"unversioned-url",mapVersion:source.mapVersion},revision); }
    finally {learning.close();}
  }

  getIntelligenceBatch(batchId:string) {
    const batch=this.store.listRunsByBatch(batchId).flatMap((run)=>{
      const snapshot=this.store.getRunSnapshot(run.runId);
      if (!snapshot?.intelligence) return [];
      return [{runId:run.runId,state:run.state,verdict:run.verdict,stopReason:run.stopReason,goalVerification:run.goalVerification,
        actionsCount:run.actionsCount,modelCallsCount:run.modelCallsCount,elapsedWallMs:run.elapsedWallMs,finishedAt:run.finishedAt,
        strategy:snapshot.intelligence.strategy,restoredFrom:snapshot.intelligence.checkpoint?.sourceRunId??null,
        nextCheckpointAvailable:Boolean(readCheckpoint(this.dataDir,run.runId,snapshot,snapshot.intelligence))}];
    });
    const winner=batch.filter((r)=>r.state==="completed" && r.goalVerification==="verified_pass" && r.actionsCount>0)
      .sort((a,b)=>(a.finishedAt??"").localeCompare(b.finishedAt??"") || a.runId.localeCompare(b.runId))[0]??null;
    return { batchId,branches:batch,winner };
  }

  cancelIntelligenceBatch(batchId:string) {
    const {branches}=this.getIntelligenceBatch(batchId);
    if (!branches.length) throw new InvalidInputError("Unknown Learning Engine batch");
    return branches.map((branch)=>this.cancelRun(branch.runId));
  }

  queryRunMap(runId:string,observationId:string) {
    this.getRun(runId);
    if (!/^obs_\d+$/.test(observationId)) throw new InvalidInputError("Invalid observation id");
    const snapshot=this.store.getRunSnapshot(runId);
    if (!snapshot?.intelligence) return null;
    return readMapAdvisory(this.dataDir,runId,observationId,snapshot.intelligence.mapVersion);
  }

  getLearningReport(runId: string, includeEvidence=false) {
    const run = this.getRun(runId);
    const engine = this.store.getRunSnapshot(run.runId)?.intelligence;
    if (!engine) return null;
    const learning = new LearningStore(this.dataDir);
    try {
      const report=learning.getReport(engine.scope,runId,runId);
      if (!includeEvidence || !report) return report;
      const records=learning.getExperiences(engine.scope,runId,runId);
      return {...report,records,unverifiedVisionCandidates:inspectVisionCandidates(records)};
    } finally { learning.close(); }
  }

  startRunBatch(
    input: StartRunInput,
    opts: {
      requireLiveWorker?: boolean;
      /** Internal provenance-preserving options for reruns of an existing frozen lineage. */
      frozenModelConfig?: FrozenModelConfig;
      frozenGuidance?: Pick<RunSnapshot, "helperModelConfig" | "gameGuide" | "extraInstruction">;
      guidedStart?: boolean;
      frozenAnalysisCacheKey?: string | null;
      frozenLearningClock?: boolean;
      frozenPreset?: Preset;
      testPlan?: RunSnapshot["testPlan"];
    } = {},
  ): StartRunBatchResult {
    if (opts.requireLiveWorker && !this.store.hasLiveWorker()) {
      throw new WorkerUnavailableError();
    }
    const { parsed, baseDir, manifestPath } = this.resolveManifestForStart(input);
    const manifest = parsed.manifest;
    const original = parsed.scenarios.get(input.scenarioId);
    if (input.goal !== undefined && (typeof input.goal !== "string" || !input.goal.trim() || input.goal.length > 16_000)) {
      throw new InvalidInputError("Goal must contain 1 to 16000 characters");
    }
    if (!original) throw new UnknownTargetError(`Unknown scenario: ${input.scenarioId}`);
    let scenario = input.goal !== undefined ? { ...original, goal: input.goal } : original;
    const configuredTarget = parsed.targets.get(scenario.targetId);
    if (!configuredTarget) throw new UnknownTargetError(`Unknown target: ${scenario.targetId}`);
    const builds = this.listBuilds(manifest.projectId);
    const versionedTarget = configuredTarget.type === "static-dir" && configuredTarget.id === manifest.targets[0]?.id;
    const selectedBuild = versionedTarget
      ? input.buildVersion === undefined
        ? builds[builds.length - 1]
        : builds.find((b) => b.version === input.buildVersion)
      : undefined;
    if (input.buildVersion !== undefined && !selectedBuild) {
      throw new InvalidInputError(`Build version ${input.buildVersion} is unavailable for scenario ${scenario.id}`);
    }
    const target: Target = input.buildVersion !== undefined && selectedBuild && configuredTarget.type === "static-dir"
      ? { ...configuredTarget, dir: selectedBuild.dir, entry: selectedBuild.entry }
      : configuredTarget;
    const presetId = input.presetId ?? scenario.preset;
    const requestedProfileIds = input.profileIds && input.profileIds.length > 0
      ? [...new Set(input.profileIds)]
      : [input.profileId ?? scenario.profile];
    if (requestedProfileIds.length === 0 || requestedProfileIds.length > 4) {
      throw new InvalidInputError("Provide between 1 and 4 profileIds");
    }
    const profiles = requestedProfileIds.map((id) => {
      const profile = parsed.profiles.get(id);
      if (!profile) throw new InvalidInputError(`Unknown profile: ${id}`);
      return profile;
    });
    const resumed = input.resumeFromRunId ? this.store.getRunSnapshot(input.resumeFromRunId) : undefined;
    const newGuidedRun = opts.guidedStart && scenario.mode === "explore" && !input.resumeFromRunId && !opts.frozenGuidance;
    const durationMinutes = input.durationMinutes ?? (newGuidedRun ? 15 : undefined);
    if (newGuidedRun && durationMinutes !== undefined && durationMinutes < 15) {
      throw new InvalidInputError("AI exploration requires at least 15 minutes.");
    }
    if (newGuidedRun && !manifest.gameGuide) {
      throw new InvalidInputError("Save a game guide in the project before starting an AI test.");
    }
    const guidance = resumed ?? opts.frozenGuidance;
    if (input.extraInstruction !== undefined && (typeof input.extraInstruction !== "string" || input.extraInstruction.length > 4000)) {
      throw new InvalidInputError("Extra test instructions must be at most 4000 characters.");
    }
    const gameGuide = scenario.mode === "explore" ? (guidance ? guidance.gameGuide ?? null : manifest.gameGuide ?? null) : null;
    const extraInstruction = guidance
      ? guidance.extraInstruction ?? null : input.extraInstruction?.trim() || null;
    if (durationMinutes !== undefined &&
        (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 180)) {
      throw new InvalidInputError("durationMinutes must be an integer from 1 to 180");
    }
    const basePreset = parsed.presets.get(presetId);
    if (!basePreset) throw new InvalidInputError(`Unknown preset: ${presetId}`);
    const preset = opts.frozenPreset ?? scalePreset(basePreset, durationMinutes);
    const sourcePreset = resumed?.preset;
    const frozenClock = sourcePreset ? sourcePreset.pauseGameClockDuringDecision === true : opts.frozenLearningClock;
    const learningClock = frozenClock ?? (preset.pauseGameClockDuringDecision === true);
    const resolvedPreset = learningClock === (preset.pauseGameClockDuringDecision === true)
      ? preset : { ...preset, pauseGameClockDuringDecision: learningClock };
    if (learningClock && (scenario.mode !== "explore" || target.type === "https-url")) {
      throw new InvalidInputError("Learning clock requires local exploratory gameplay");
    }
    if (scenario.mode === "explore" && preset.maxModelCalls < 1) {
      throw new InvalidInputError("Explore scenario requires preset.maxModelCalls >= 1");
    }
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length === 0 || input.idempotencyKey.length > 128) {
        throw new InvalidInputError("Invalid idempotencyKey");
      }
    }

    const manifestHash = sha256Buffer(stableStringify(manifest));

    // Resolve route steps and static build hash BEFORE creating the run so the
    // immutable snapshot represents exactly what the worker will execute.
    let routeSteps: RouteStep[] | null = null;
    let routeHash: string | null = null;
    let routeStartState: RouteStartState | null = null;
    let routeSessionBoundaries: number[] | null = null;
    let routeSessionClocks: RouteSessionClock[] | null = null;
    if (scenario.mode !== "explore") {
      if (scenario.steps && scenario.steps.length > 0) {
        routeSteps = scenario.steps;
        routeHash = sha256Buffer(stableStringify(scenario.steps));
      } else if (scenario.route) {
        const routePath = path.isAbsolute(scenario.route)
          ? scenario.route
          : path.resolve(baseDir, scenario.route);
        let routeBytes: Buffer;
        try {
          routeBytes = fs.readFileSync(routePath);
        } catch {
          throw new InvalidInputError(`Route file not found: ${routePath}`);
        }
        let parsedRouteRaw: unknown;
        try {
          parsedRouteRaw = JSON.parse(routeBytes.toString("utf-8"));
        } catch {
          throw new InvalidInputError(`Route file is not valid JSON: ${routePath}`);
        }
        const routeParsed = RouteSchema.safeParse(parsedRouteRaw);
        if (!routeParsed.success) {
          throw new InvalidInputError(
            `Invalid route file ${routePath}: ${routeParsed.error.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("; ")}`,
          );
        }
        routeSteps = routeParsed.data.steps;
        routeStartState = routeParsed.data.startState ?? null;
        routeSessionBoundaries = routeParsed.data.sessionBoundaries ?? null;
        routeSessionClocks = routeParsed.data.sessionClocks ?? null;
        routeHash = sha256Buffer(routeBytes);
      } else {
        routeSteps = [];
        routeHash = sha256Buffer(stableStringify([]));
      }
    }

    let buildDigest: string | null = null;
    if (target.type === "static-dir") {
      const dir = path.isAbsolute(target.dir) ? target.dir : path.resolve(baseDir, target.dir);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new InvalidInputError(`static-dir target not found: ${dir}`);
      }
      buildDigest = computeBuildManifest(dir).digest;
    }

    if (input.buildVersion !== undefined && buildDigest !== selectedBuild?.digest) {
      throw new ConflictError("Selected build content has changed; import it as a new build");
    }
    const engineOptions = input.intelligence === undefined ? null : IntelligenceOptionsSchema.safeParse(input.intelligence);
    if (engineOptions && !engineOptions.success) throw new InvalidInputError(engineOptions.error.message);
    const settings = engineOptions?.data;
    if (settings && input.resumeFromRunId) throw new InvalidInputError("Use a map-free legacy resume or the Learning Engine checkpoint, not both");
    if (settings && scenario.mode !== "explore") throw new InvalidInputError("A game map is only used in exploratory runs");
    const source = settings ? readGameMap(this.dataDir, manifest.projectId, target.id, buildDigest) : null;
    const visualMap = source && mapIsObservedOnly(source.map);
    // Existing visual-only QA remains black-box. Source-confirmed/user secret
    // layouts need scenario permission or an explicit map-only opt-in. Do
    // not switch the scenario observationMode; that would also reveal probes
    // and cached source analysis outside the scope of the checkbox.
    const usableSource = source && (scenario.observationMode !== "visual-only" || visualMap || settings?.allowSourceMap) ? source : null;
    let intelligence: FrozenIntelligence | undefined;
    if (settings && usableSource) {
      const scope = { projectId:manifest.projectId, buildDigest:buildDigest??"unversioned-url",mapVersion:usableSource.mapVersion };
      const learning = new LearningStore(this.dataDir);
      try {
        intelligence = {...usableSource, scope, knowledge:learning.getSnapshot(scope), mode:settings.mode,
          learn:settings.learn && buildDigest !== null, levelGoal:settings.levelGoal,allowSourceMap:settings.allowSourceMap,strategy:"safe",branches:settings.branches};
      } finally { learning.close(); }
    }
    if (settings?.levelGoal) {
      const complete=intelligence?.map.visibleDom?.completeSelector;
      if (target.type!=="static-dir" || !complete || learningClock) {
        throw new InvalidInputError("A one-level race requires a static build and a map with a visible board and completion marker in real-time mode");
      }
      scenario={...scenario,goal:"Complete the current mapped level and stop at its visible completion marker.",
        terminalPostcondition:{type:"selectorVisible",selector:complete}};
    }
    const branchCount=settings?.branches ?? 1;
    if (branchCount>1 && (!scenario.terminalPostcondition||scenario.terminalPostcondition.type==="pixelChanged")) {
      throw new InvalidInputError("Parallel races need an independent scenario verifier. Use the one-level option for an eligible visible-board map.");
    }
    if ((branchCount>1||settings?.checkpointRunId) && (target.type!=="static-dir" || !intelligence?.map.visibleDom || profiles.length!==1 || learningClock)) {
      throw new InvalidInputError("Checkpoint branches require one device profile, a visible-board map for a local static build, and real-time mode");
    }
    if (settings?.checkpointRunId && !intelligence?.map.checkpoint) throw new InvalidInputError("This map has no explicit save checkpoint capability");
    const createdAt = new Date().toISOString();
    // Freeze the effective model/provider/pricing/consent selection once, at
    // enqueue time. Later Agent Studio edits must not change queued runs.
    let modelConfig = opts.frozenModelConfig
      ? structuredClone(opts.frozenModelConfig)
      : freezeModelConfig(manifest, this.dataDir);
    if (input.resumeFromRunId) {
      // Resume stays on the previous run's frozen model/provider/consent
      // lineage instead of re-resolving mutable Studio settings.
      if (resumed) modelConfig = frozenConfigFromSnapshot(resumed.manifest, resumed.modelConfig);
    }
    let helperModelConfig: FrozenModelConfig | null = null;
    if (scenario.mode === "explore" && modelConfig.provider !== "fake") {
      // An explicit manifest that denies external transfer cannot be
      // overridden by a Studio role; legacy runs keep their frozen lineage.
      helperModelConfig = guidance ? guidance.helperModelConfig ?? null
        : manifest.model?.allowExternalModel === false ? null : freezeHelperConfig(this.dataDir);
      if (helperModelConfig && preset.maxCostUsd !== undefined && helperModelConfig.provider === "omp") {
        throw new FrozenConfigError("cost_cap_unsupported", "A hard cost cap requires an API helper with known pricing, or no helper.");
      }
    }
    if (helperModelConfig?.profileId && helperModelConfig.profileId === modelConfig.profileId) {
      throw new InvalidInputError("Primary and helper must be different model profiles.");
    }
    const analysisCache = readAnalysisCache(this.dataDir, manifest.projectId);
    let analysisCacheKey = opts.frozenAnalysisCacheKey !== undefined
      ? opts.frozenAnalysisCacheKey
      : analysisCache.entry &&
          (input.buildVersion === undefined || analysisCache.entry.identity.contentDigest === buildDigest) &&
          evaluateAnalysisCache(analysisCache.entry, analysisCache.entry.key, Date.now(), analysisCache.corrupt) === "hit"
        ? analysisCache.entry.key
        : null;
    if (input.resumeFromRunId) {
      const previousSnapshot = this.store.getRunSnapshot(input.resumeFromRunId);
      if (previousSnapshot?.analysisCacheKey !== undefined) {
        analysisCacheKey = previousSnapshot.analysisCacheKey ?? null;
      }
    }
    const perProfile = profiles.flatMap((profile)=>Array.from({length:branchCount},(_,i)=>({profile,index:i}))).map(({profile,index}) => {
      const branchEngine:FrozenIntelligence|undefined=intelligence?{...intelligence,
        strategy:index===2?"learned":index===1?"creative":"safe"}:undefined;
      const snapshot: RunSnapshot = {
        version: 1,
        projectId: manifest.projectId,
        manifest,
        manifestHash,
        target,
        scenario,
        profile,
        preset: resolvedPreset,
        routeSteps,
        routeStartState,
        routeSessionBoundaries,
        routeSessionClocks,
        routeHash,
        permissions: { allowReload: scenario.allowReload },
        buildDigest,
        ...(selectedBuild && buildDigest === selectedBuild.digest
          ? { buildVersion: selectedBuild.version, buildLabel: selectedBuild.label } : {}),
        ...(opts.testPlan ? { testPlan: opts.testPlan } : {}),
        ...(input.resumeFromRunId ? { resumeFromRunId: input.resumeFromRunId } : {}),
        modelConfig,
        helperModelConfig,
        gameGuide,
        extraInstruction,
        analysisCacheKey,
        ...(branchEngine ? { intelligence:branchEngine } : {}),
        createdAt,
      };
      if (settings?.checkpointRunId && branchEngine) {
        const prior=this.getRun(settings.checkpointRunId);
        if (prior.state!=="completed" || prior.goalVerification!=="verified_pass" || prior.actionsCount===0) {
          throw new InvalidInputError("Only a verified completing run with dispatched gameplay may be checkpointed");
        }
        const checkpoint=readCheckpoint(this.dataDir,prior.runId,snapshot,branchEngine);
        if (!checkpoint) throw new InvalidInputError("No compatible private checkpoint for this build, scenario, or device");
        branchEngine.checkpoint=checkpoint;
      }
      const payload = {
        projectId: manifest.projectId,
        targetId: target.id,
        scenarioId: scenario.id,
        presetId,
        profileId: profile.id,
        mode: scenario.mode,
        scenario: {
          goal: scenario.goal ?? null,
          allowReload: scenario.allowReload,
          route: scenario.route ?? null,
          steps: scenario.steps ?? null,
          seed: scenario.seed ?? null,
        },
        manifestPath,
        manifestHash,
        routeHash,
        routeStartState,
        routeSessionBoundaries,
        routeSessionClocks,
        ...(input.buildVersion !== undefined ? { buildVersion: input.buildVersion, buildDigest } : {}),
        profile,
        preset: resolvedPreset,
        permissions: { allowReload: scenario.allowReload },
        modelConfig,
        helperModelConfig,
        gameGuide,
        extraInstruction,
        analysisCacheKey,
        ...(branchEngine ? {intelligence:{mode:branchEngine.mode, revision:branchEngine.knowledge.revision,
          mapVersion:branchEngine.mapVersion,strategy:branchEngine.strategy,learn:branchEngine.learn,levelGoal:branchEngine.levelGoal===true,allowSourceMap:branchEngine.allowSourceMap===true,
          checkpoint:branchEngine.checkpoint?.digest??null}} : {}),
      };
      return { profileId: profile.id, snapshot, payload };
    });
    const payloadHash = sha256Buffer(stableStringify({
      batch: perProfile.map((entry) => ({
        profileId: entry.profileId,
        profile: entry.payload.profile,
        payload: entry.payload,
      })),
    }));
    const { batch, runs, created } = this.store.createBatchAndRuns({
      projectId: manifest.projectId,
      targetId: target.id,
      scenarioId: scenario.id,
      presetId,
      mode: scenario.mode,
      idempotencyKey: input.idempotencyKey ?? null,
      payloadHash,
      runs: perProfile.map((entry) => ({
        profileId: entry.profileId,
        snapshotJson: JSON.stringify(entry.snapshot),
        isolatedBranch:branchCount>1,
      })),
    });
    return { runs, batchId: batch.batchId, created };
  }

  getRun(runId: string): Run {
    if (!RUN_ID_PATTERN.test(runId)) throw new InvalidInputError(`Invalid run id: ${runId}`);
    const run = this.store.getRun(runId);
    if (!run) throw new RunNotFoundError(runId);
    return run;
  }

  listFindings(runId: string, options: { limit?: number; cursor?: string | null } = {}): {
    findings: Finding[];
    nextCursor: string | null;
  } {
    this.getRun(runId);
    return this.store.listFindings(runId, options);
  }

  cancelRun(runId: string): { run: Run; alreadyTerminal: boolean } {
    this.getRun(runId);
    return this.store.requestCancel(runId);
  }

  private readArtifactFile(runId: string, artifact: ArtifactRecord): { abs: string; buffer: Buffer } {
    const dir = this.runDir(runId);
    const abs = safeRealPath(dir, artifact.relPath);
    const buffer = fs.readFileSync(abs);
    return { abs, buffer };
  }

  /** Resolve a registered artifact to a real file path for streaming (UI/API). */
  getArtifactFile(runId: string, artifactId: string): { artifact: ArtifactRecord; abs: string; size: number } {
    this.getRun(runId);
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) {
      throw new ForbiddenError(`Invalid or unregistered artifactId: ${artifactId}`);
    }
    const artifact = this.store.getArtifact(runId, artifactId);
    if (!artifact) throw new ForbiddenError(`Artifact not registered for run: ${artifactId}`);
    const abs = safeRealPath(this.runDir(runId), artifact.relPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new ForbiddenError(`Artifact file missing: ${artifactId}`);
    }
    if (!stat.isFile()) throw new ForbiddenError(`Artifact is not a file: ${artifactId}`);
    return { artifact, abs, size: stat.size };
  }

  /** Timeline events for a run, optionally only those after `afterSeq`. */
  getTimeline(runId: string, afterSeq = -1): TimelineEvent[] {
    this.getRun(runId);
    const dir = this.runDir(runId);
    const gzPath = path.join(dir, "timeline.jsonl.gz");
    const rawPath = path.join(dir, "timeline.jsonl");
    const events = fs.existsSync(gzPath)
      ? readTimelineEventsLenient(gzPath)
      : fs.existsSync(rawPath)
        ? readTimelineEventsLenient(rawPath)
        : [];
    return events.filter((e) => e.seq > afterSeq);
  }

  getArtifact(runId: string, artifactId: string): ArtifactView {
    this.getRun(runId);
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) {
      throw new ForbiddenError(`Invalid or unregistered artifactId: ${artifactId}`);
    }
    const artifact = this.store.getArtifact(runId, artifactId);
    if (!artifact) throw new ForbiddenError(`Artifact not registered for run: ${artifactId}`);
    const uri = `playtest://runs/${runId}/artifacts/${artifactId}`;
    const base: ArtifactView = {
      artifactId: artifact.artifactId,
      runId: artifact.runId,
      kind: artifact.kind,
      relPath: artifact.relPath,
      mime: artifact.mime,
      bytes: artifact.bytes,
      sha256: artifact.sha256,
      uri,
      preview: { type: "none" },
    };
    if (artifact.kind === "zip") return base;
    const { buffer } = this.readArtifactFile(runId, artifact);
    if (artifact.mime.startsWith("text/") || artifact.mime === "application/json") {
      const text = buffer.toString("utf-8");
      const cap = 16384;
      return {
        ...base,
        preview: {
          type: "text",
          text: text.length > cap ? text.slice(0, cap) : text,
          truncated: text.length > cap,
        },
      };
    }
    if (artifact.mime.startsWith("image/") && buffer.byteLength <= 262144) {
      return {
        ...base,
        preview: {
          type: "image",
          dataUri: `data:${artifact.mime};base64,${buffer.toString("base64")}`,
        },
      };
    }
    return base;
  }

  readArtifactResource(runId: string, artifactId: string): { uri: string; mimeType: string; text?: string; blobBase64?: string } {
    this.getRun(runId);
    if (!ARTIFACT_ID_PATTERN.test(artifactId)) {
      throw new ForbiddenError(`Invalid or unregistered artifactId: ${artifactId}`);
    }
    const artifact = this.store.getArtifact(runId, artifactId);
    if (!artifact) throw new ForbiddenError(`Artifact not registered for run: ${artifactId}`);
    const uri = `playtest://runs/${runId}/artifacts/${artifactId}`;
    const { buffer } = this.readArtifactFile(runId, artifact);
    const isText = artifact.mime.startsWith("text/") || artifact.mime === "application/json";
    if (isText) {
      if (buffer.byteLength > 512 * 1024) {
        throw new ForbiddenError("Text artifact too large for resource read");
      }
      return { uri, mimeType: artifact.mime, text: buffer.toString("utf-8") };
    }
    if (buffer.byteLength > 2 * 1024 * 1024) {
      throw new ForbiddenError("Binary artifact too large for resource read");
    }
    return { uri, mimeType: artifact.mime, blobBase64: buffer.toString("base64") };
  }

  readReportResource(runId: string): { uri: string; mimeType: string; text: string } {
    this.ensureRunReport(runId);
    const dir = this.runDir(runId);
    const abs = safeRealPath(dir, "report.md");
    return {
      uri: `playtest://runs/${runId}/report`,
      mimeType: "text/markdown",
      text: fs.readFileSync(abs, "utf-8"),
    };
  }

  readFindingsResource(runId: string): { uri: string; mimeType: string; text: string } {
    this.getRun(runId);
    const findings = this.store.listFindings(runId, { limit: 50 }).findings;
    return {
      uri: `playtest://runs/${runId}/findings`,
      mimeType: "application/json",
      text: JSON.stringify(findings, null, 2),
    };
  }

  /** Regenerate report/exports for a terminal run if missing (e.g. crash recovery). */
  ensureRunReport(runId: string): string {
    const run = this.getRun(runId);
    const dir = this.runDir(runId);
    const reportPath = path.join(dir, "report.md");
    if (fs.existsSync(reportPath)) return fs.readFileSync(reportPath, "utf-8");
    const snapshot = this.store.getRunSnapshot(runId);
    let manifest: Manifest | null = snapshot?.manifest ?? null;
    if (!manifest) {
      try {
        manifest = this.loadProject(run.projectId).parsed.manifest;
      } catch {
        manifest = null;
      }
    }
    const findings = this.store.listFindings(runId, { limit: 50 }).findings;
    if (!manifest) {
      const md = `# AI Game Playtest Report — ${run.runId}\n\n## 1. Status / Build / Profile\n\n- State: ${run.state} | Verdict: ${run.verdict ?? "null"} | StopReason: ${run.stopReason ?? "null"}\n- Error: ${run.errorMessage ?? "-"}\n\n## 2. Scope\n\nManifest record not found; detailed report could not be generated.\n`;
      writeFileAtomic(reportPath, md);
      return md;
    }
    const scenario = snapshot
      ? snapshot.scenario
      : (manifest.scenarios.find((s) => s.id === run.scenarioId) ?? manifest.scenarios[0]!);
    const profile: Profile = snapshot
      ? snapshot.profile
      : ([...BUILTIN_PROFILES, ...manifest.profiles].find((p) => p.id === run.profileId) ??
        BUILTIN_PROFILES[0]!);
    const preset: Preset = snapshot
      ? snapshot.preset
      : ([...BUILTIN_PRESETS, ...manifest.presets].find((p) => p.id === run.presetId) ??
        BUILTIN_PRESETS[0]!);
    const target = snapshot ? snapshot.target : manifest.targets.find((t) => t.id === run.targetId);
    const targetUrl =
      target && target.type !== "static-dir" ? redactUrl(target.url) : target ? `static-dir:${path.basename(target.dir)}` : "unknown";
    let timelineEvents: ReturnType<typeof readTimelineEvents> = [];
    const gzPath = path.join(dir, "timeline.jsonl.gz");
    const rawPath = path.join(dir, "timeline.jsonl");
    try {
      if (fs.existsSync(gzPath)) timelineEvents = readTimelineEvents(gzPath);
      else if (fs.existsSync(rawPath)) timelineEvents = readTimelineEvents(rawPath);
    } catch {
      timelineEvents = [];
    }
    const findingsBySeverity = { P0: 0, P1: 0, P2: 0, P3: 0 } as Record<"P0" | "P1" | "P2" | "P3", number>;
    const findingsByClass: Record<string, number> = {};
    for (const f of findings) {
      findingsBySeverity[f.severity]++;
      findingsByClass[f.class] = (findingsByClass[f.class] ?? 0) + 1;
    }
    const metrics: ReportMetrics = {
      elapsedWallMs: run.elapsedWallMs,
      clockMode: preset.pauseGameClockDuringDecision ? "learning-paused" : "real-time",
      actionsCount: run.actionsCount,
      modelCallsCount: run.modelCallsCount,
      artifactBytes: run.artifactBytes,
      observations: timelineEvents.filter((e) => e.type === "observation.captured").length,
      consoleEvents: timelineEvents.filter((e) => e.type === "console.event").length,
      consoleErrors: timelineEvents.filter((e) => e.type === "console.event" && e.level === "error").length,
      pageErrors: timelineEvents.filter((e) => e.type === "page.error").length,
      networkNon2xx: timelineEvents.filter((e) => e.type === "network.non2xx").length,
      networkFailed: timelineEvents.filter((e) => e.type === "network.failed").length,
      networkBlockedByPolicy: timelineEvents.filter((e) => e.type === "network.blocked_by_policy").length,
      screenshotsSaved: this.store.listArtifacts(runId).filter((a) => a.kind === "thumbnail").length,
      screenshotsDropped: 0,
      postconditionChecks: timelineEvents.filter((e) => e.type === "action.result" && e.postcondition).length,
      postconditionFailures: timelineEvents.filter(
        (e) => e.type === "action.result" && e.postcondition && !e.postcondition.ok,
      ).length,
      findingsBySeverity,
      findingsByClass,
      perf: null,
      modelProvider: null,
      modelTokens: null,
      budgetLimits: {
        maxWallMs: preset.maxWallMs,
        maxActions: preset.maxActions,
        maxModelCalls: preset.maxModelCalls,
        maxModelAttempts: preset.maxModelAttempts ?? null,
        maxCostUsd: preset.maxCostUsd ?? null,
        maxArtifactBytes: preset.maxArtifactBytes,
        maxIdleMs: preset.maxIdleMs,
      },
      transitionVerification: null,
      modelConfig: snapshot?.modelConfig
        ? {
            provider: snapshot.modelConfig.provider,
            model: snapshot.modelConfig.model || null,
            source: snapshot.modelConfig.source,
            language: snapshot.modelConfig.language,
            externalTransferConsent: snapshot.modelConfig.externalTransferConsent,
          }
        : null,
    };
    const exports = writeRunExports({
      run,
      manifest,
      scenario,
      profile,
      preset,
      findings,
      metrics,
      buildDigest: snapshot?.buildDigest ?? null,
      targetType: target?.type ?? "unknown",
      targetUrlRedacted: targetUrl,
      runDir: dir,
    });
    for (const file of exports.files) {
      this.store.upsertArtifactByRelPath({
        runId,
        kind: file.kind,
        relPath: file.relPath,
        mime: file.mime,
        bytes: file.bytes,
        sha256: file.sha256,
      });
    }
    return exports.reportMarkdown;
  }

  async exportReport(runId: string, outputPath?: string): Promise<ExportReportResult> {
    const run = this.getRun(runId);
    if (!isTerminalState(run.state)) {
      throw new ConflictError(`Run ${runId} is not terminal (state=${run.state}); wait or cancel before exporting`);
    }
    const reportMarkdown = this.ensureRunReport(runId);
    const dir = this.runDir(runId);
    const zipPath = path.join(dir, "qa-result.zip");
    const packaged = await packageRun(dir, zipPath);
    const artifact = this.store.upsertArtifactByRelPath({
      runId,
      kind: "zip",
      relPath: "qa-result.zip",
      mime: "application/zip",
      bytes: packaged.bytes,
      sha256: packaged.sha256,
    });
    let finalZipPath = zipPath;
    if (outputPath) {
      const target = path.resolve(outputPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      fs.copyFileSync(zipPath, tmp);
      fs.renameSync(tmp, target);
      finalZipPath = target;
    } else {
      const defaultOut = path.join(this.exportsDir, `${runId}.zip`);
      const tmp = `${defaultOut}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      fs.copyFileSync(zipPath, tmp);
      fs.renameSync(tmp, defaultOut);
      finalZipPath = defaultOut;
    }
    return {
      runId,
      reportMarkdown,
      zipPath: finalZipPath,
      zipBytes: packaged.bytes,
      zipSha256: packaged.sha256,
      artifact,
    };
  }

  getBatchSummary(batchId: string): {
    batchId: string;
    total: number;
    passed: number;
    failed: number;
    partial: number;
    cancelled: number;
    inconclusive: number;
    running: number;
    queued: number;
    verdict: "passed" | "failed" | "partial" | "inconclusive" | "running";
    runs: ReturnType<RunStore["listRunsByBatch"]>;
  } {
    const runs = this.store.listRunsByBatch(batchId);
    if (runs.length === 0) {
      throw new UnknownTargetError(`Unknown batch: ${batchId}`);
    }
    let passed = 0;
    let failed = 0;
    let partial = 0;
    let cancelled = 0;
    let inconclusive = 0;
    let running = 0;
    let queued = 0;
    for (const r of runs) {
      if (r.state === "queued") queued++;
      else if (!isTerminalState(r.state)) running++;
      else if (r.state === "cancelled") cancelled++;
      else if (r.verdict === "passed") passed++;
      else if (r.verdict === "failed") failed++;
      else if (r.verdict === "partial") partial++;
      else inconclusive++;
    }
    const verdict =
      running > 0 || queued > 0
        ? "running"
        : failed > 0
          ? "failed"
          : partial > 0 || cancelled > 0
            ? "partial"
            : passed === runs.length
              ? "passed"
              : "inconclusive";
    return {
      batchId,
      total: runs.length,
      passed,
      failed,
      partial,
      cancelled,
      inconclusive,
      running,
      queued,
      verdict,
      runs,
    };
  }

  exportRunAsRoute(runId: string): {
    route: { version: 1; startState?: { profileId?: string; viewportCss?: { width: number; height: number }; visualHash?: string | null }; sessionBoundaries?: number[]; sessionClocks?: RouteSessionClock[]; steps: RouteStep[] };
    sourceRunId: string;
    skippedActionIds: string[];
  } {
    this.getRun(runId);
    const snapshot = this.store.getRunSnapshot(runId);
    const dir = this.runDir(runId);
    const rawPath = path.join(dir, "timeline.jsonl");
    const gzPath = path.join(dir, "timeline.jsonl.gz");
    const timelinePath = fs.existsSync(rawPath) ? rawPath : fs.existsSync(gzPath) ? gzPath : null;
    if (!timelinePath) {
      throw new InvalidInputError(`No timeline found for run ${runId}`);
    }
    const content = timelinePath.endsWith(".gz")
      ? zlib.gunzipSync(fs.readFileSync(timelinePath)).toString("utf-8")
      : fs.readFileSync(timelinePath, "utf-8");
    interface IntentRecord {
      actionId: string;
      input: unknown;
      description?: string;
      runId: string;
      segmentStart: boolean;
      intentTMs: number | null;
      timingBaseTMs: number | null;
      timingBaseUtcMs: number | null;
      resultTMs: number | null;
      result: {
        dispatched: boolean;
        error: string | null;
        postcondition: { ok: boolean; detail: string } | null;
        observationBefore: string | null;
        observationAfter: string | null;
      } | null;
    }
    const observations = new Map<string, { visualHash: string | null; duplicate: boolean }>();
    const pending = new Map<string, IntentRecord[]>();
    const intentsInOrder: IntentRecord[] = [];
    let startViewport: { width: number; height: number } | undefined;
    let startVisualHash: string | null | undefined;
    let sawObservation = false;
    let pendingSegmentStart = false;
    let segmentFirstObsTMs: number | null = null;
    let segmentFirstObsUtcMs: number | null = null;
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const sourceRun = typeof ev["runId"] === "string" ? ev["runId"] : "";
      const type = typeof ev["type"] === "string" ? ev["type"] : "";
      // Learning timelines mark the cumulative host pause duration on action
      // events. Remove it from offsets used for replay, never from real wall
      // time budgets or reports.
      const eventTime = typeof ev["tMs"] === "number" && Number.isFinite(ev["tMs"])
        ? Math.max(0, ev["tMs"] - (typeof ev["gameClockPausedMs"] === "number" && Number.isFinite(ev["gameClockPausedMs"])
          ? Math.max(0, ev["gameClockPausedMs"]) : 0))
        : null;
      if (type === "run.started") {
        // Each run segment starts a fresh page; timing offsets are relative to
        // that segment's first observation.
        segmentFirstObsTMs = null;
        segmentFirstObsUtcMs = null;
        if (intentsInOrder.length > 0) {
          // A resumed run started a fresh page session; replay must reload here.
          pendingSegmentStart = true;
        }
      }
      if (type === "observation.captured" && typeof ev["observationId"] === "string") {
        if (segmentFirstObsTMs === null && typeof ev["tMs"] === "number" && Number.isFinite(ev["tMs"])) {
          segmentFirstObsTMs = ev["tMs"];
          const utc = typeof ev["utc"] === "string" ? Date.parse(ev["utc"]) : NaN;
          segmentFirstObsUtcMs = Number.isSafeInteger(utc) && utc >= 0 ? utc : null;
        }
        const hash = typeof ev["visualHash"] === "string" ? ev["visualHash"] : null;
        const duplicate = ev["duplicateOfPrevious"] === true;
        observations.set(`${sourceRun}:${ev["observationId"]}`, { visualHash: hash, duplicate });
        if (!sawObservation) {
          sawObservation = true;
          startVisualHash = hash;
          const vp = ev["viewportCss"];
          if (vp && typeof vp === "object") {
            const rec = vp as { width?: unknown; height?: unknown };
            if (typeof rec.width === "number" && typeof rec.height === "number") {
              startViewport = { width: rec.width, height: rec.height };
            }
          }
        }
      } else if (type === "action.intent" && typeof ev["actionId"] === "string") {
        const rec: IntentRecord = {
          actionId: ev["actionId"],
          input: ev["input"],
          ...(typeof ev["description"] === "string" && ev["description"] ? { description: ev["description"] } : {}),
          runId: sourceRun,
          segmentStart: pendingSegmentStart,
          intentTMs: eventTime,
          timingBaseTMs: segmentFirstObsTMs,
          timingBaseUtcMs: segmentFirstObsUtcMs,
          resultTMs: null,
          result: null,
        };
        pendingSegmentStart = false;
        intentsInOrder.push(rec);
        const key = `${sourceRun}:${ev["actionId"]}`;
        const queue = pending.get(key) ?? [];
        queue.push(rec);
        pending.set(key, queue);
      } else if (type === "action.result" && typeof ev["actionId"] === "string") {
        const key = `${sourceRun}:${ev["actionId"]}`;
        const queue = pending.get(key);
        const rec = queue && queue.length > 0
          ? queue.shift()!
          : intentsInOrder.find((candidate) =>
              candidate.actionId === ev["actionId"] && candidate.result === null && candidate.runId === sourceRun);
        if (!rec) continue;
        const post = ev["postcondition"] && typeof ev["postcondition"] === "object"
          ? (ev["postcondition"] as { ok?: unknown; detail?: unknown })
          : null;
        rec.result = {
          dispatched: ev["dispatched"] === true,
          error: ev["mapGuard"] === "failed" || ev["mapGuard"] === "unverified" ? "map_guard_unverified" : typeof ev["error"] === "string" ? ev["error"] : null,
          postcondition: post && typeof post.ok === "boolean"
            ? { ok: post.ok, detail: typeof post.detail === "string" ? post.detail : "" }
            : null,
          observationBefore: typeof ev["observationBefore"] === "string" ? ev["observationBefore"] : null,
          observationAfter: typeof ev["observationAfter"] === "string" ? ev["observationAfter"] : null,
        };
        rec.resultTMs = eventTime;
      }
    }
    const steps: RouteStep[] = [];
    const skippedActionIds: string[] = [];
    const sessionBoundaries: number[] = [];
    const sessionClocks: RouteSessionClock[] = [];
    let clocksComplete = true;
    let pendingBoundary = false;
    for (const intent of intentsInOrder) {
      if (intent.segmentStart && steps.length > 0) pendingBoundary = true;
      const result = intent.result;
      if (
        !result ||
        !result.dispatched ||
        Boolean(result.error) ||
        (result.postcondition !== null && !result.postcondition.ok)
      ) {
        skippedActionIds.push(intent.actionId);
        continue;
      }
      let expectedVisualChange: boolean | undefined;
      if (result.observationBefore && result.observationAfter) {
        const before = observations.get(`${intent.runId}:${result.observationBefore}`);
        const after = observations.get(`${intent.runId}:${result.observationAfter}`);
        if (before?.visualHash && after?.visualHash) {
          expectedVisualChange = hammingDistance(before.visualHash, after.visualHash) > 3;
        } else if (after) {
          expectedVisualChange = !after.duplicate;
        }
      }
      const recordedTiming =
        intent.intentTMs !== null &&
        intent.timingBaseTMs !== null &&
        intent.resultTMs !== null
          ? {
              startMs: Math.max(0, Math.round(intent.intentTMs - intent.timingBaseTMs)),
              endMs: Math.max(0, Math.round(intent.resultTMs - intent.timingBaseTMs)),
            }
          : undefined;
      const candidate = {
        action: intent.input,
        ...(intent.description ? { description: intent.description } : {}),
        ...(expectedVisualChange !== undefined ? { expectedVisualChange } : {}),
        ...(recordedTiming && recordedTiming.endMs >= recordedTiming.startMs ? { timing: recordedTiming } : {}),
      };
      const parsed = RouteStepSchema.safeParse(candidate);
      if (parsed.success) {
        if (steps.length === 0 || pendingBoundary) {
          if (intent.timingBaseUtcMs === null) clocksComplete = false;
          else sessionClocks.push({ stepIndex: steps.length, timeMs: intent.timingBaseUtcMs });
        }
        if (pendingBoundary) {
          sessionBoundaries.push(steps.length);
          pendingBoundary = false;
        }
        steps.push(parsed.data);
      } else {
        skippedActionIds.push(intent.actionId);
      }
    }
    // The last UI transition of a run segment is reset by the next run's page
    // load; the boundary reload is the authoritative transition, so do not
    // fail replay on a timing-dependent modal/transition just before it.
    for (const boundary of sessionBoundaries) {
      const prior = steps[boundary - 1];
      if (prior) delete (prior as { expectedVisualChange?: boolean }).expectedVisualChange;
    }
    // The initial segment replays with normal wall-clock input timing; resumed
    // segments preserve recorded wall-clock offsets via the virtual clock so
    // level timers match without waiting the original hour.
    const firstBoundary = sessionBoundaries[0];
    if (firstBoundary !== undefined && !snapshot?.preset.pauseGameClockDuringDecision) {
      for (let i = 0; i < firstBoundary; i++) {
        delete (steps[i] as { timing?: unknown }).timing;
      }
    }

    if (steps.length === 0) {
      throw new InvalidInputError(`Run ${runId} has no valid completed actions to export as a route`);
    }
    const startState: { profileId?: string; viewportCss?: { width: number; height: number }; visualHash?: string | null } = {};
    if (snapshot?.profile.id) startState.profileId = snapshot.profile.id;
    if (startViewport) startState.viewportCss = startViewport;
    if (startVisualHash !== undefined) startState.visualHash = startVisualHash;
    const route = RouteSchema.parse({
      version: 1,
      ...(Object.keys(startState).length > 0 ? { startState } : {}),
      ...(sessionBoundaries.length > 0 ? { sessionBoundaries } : {}),
      ...(clocksComplete && sessionClocks.length > 0 ? { sessionClocks } : {}),
      steps,
    });
    return { route, sourceRunId: runId, skippedActionIds };
  }

  saveTestPlan(input: {
    planId?: string;
    projectId: string;
    name: string;
    workflow: "quick_check" | "regression" | "ai_explore";
    config: Record<string, unknown>;
  }) {
    if (input.config.extraInstruction !== undefined && (typeof input.config.extraInstruction !== "string" || input.config.extraInstruction.length > 4000)) {
      throw new InvalidInputError("Extra test instructions must be at most 4000 characters.");
    }
    if (input.config.intelligence!==undefined) IntelligenceOptionsSchema.parse(input.config.intelligence);
    return this.store.saveTestPlan(input);
  }

  getTestPlan(planId: string) {
    const plan = this.store.getTestPlan(planId);
    if (!plan) throw new UnknownTargetError(`Unknown test plan: ${planId}`);
    return plan;
  }

  listTestPlans(projectId: string) {
    return this.store.listTestPlans(projectId);
  }

  runTestPlan(
    planId: string,
    opts: { requireLiveWorker?: boolean; idempotencyKey?: string; guidedStart?: boolean } = {},
  ): StartRunBatchResult & { planVersion: number; workflow: string } {
    const plan = this.getTestPlan(planId);
    const cfg = plan.config as {
      scenarioId?: string;
      profileIds?: string[];
      presetId?: string;
      goal?: string;
      extraInstruction?: string;
      durationMinutes?: number;
      buildVersion?: number;
      intelligence?: IntelligenceOptions;
    };
    if (!cfg.scenarioId || typeof cfg.scenarioId !== "string") {
      throw new InvalidInputError(`Test plan ${planId} is missing config.scenarioId`);
    }
    const result = this.startRunBatch(
      {
        projectId: plan.projectId,
        scenarioId: cfg.scenarioId,
        profileIds: Array.isArray(cfg.profileIds) && cfg.profileIds.length > 0 ? cfg.profileIds : undefined,
        presetId: typeof cfg.presetId === "string" ? cfg.presetId : undefined,
        goal: typeof cfg.goal === "string" ? cfg.goal : undefined,
        extraInstruction: typeof cfg.extraInstruction === "string" ? cfg.extraInstruction : undefined,
        durationMinutes: typeof cfg.durationMinutes === "number" ? cfg.durationMinutes : undefined,
        buildVersion: cfg.buildVersion,
        intelligence:cfg.intelligence,
        idempotencyKey: opts.idempotencyKey,
      },
      { requireLiveWorker: opts.requireLiveWorker, guidedStart: opts.guidedStart, testPlan: { name: plan.name, version: plan.version } },
    );
    return { ...result, planVersion: plan.version, workflow: plan.workflow };
  }

  rerunFailedInBatch(batchId: string): {
    sourceBatchId: string;
    newBatchId: string;
    rerunCount: number;
    skippedPassedCount: number;
    runs: ReturnType<RunStore["listRunsByBatch"]>;
  } {
    const summary = this.getBatchSummary(batchId);
    const toRerun = summary.runs.filter(
      (r) => isTerminalState(r.state) && r.verdict !== "passed",
    );
    if (toRerun.length === 0) {
      return {
        sourceBatchId: batchId,
        newBatchId: batchId,
        rerunCount: 0,
        skippedPassedCount: summary.passed,
        runs: [],
      };
    }
    const first = toRerun[0]!;
    // Failed-only rerun is a new execution, but it must not re-resolve the
    // now-mutable Studio config or credentials: preserve the failed batch's
    // frozen model/credential-identity lineage (resume/rerun safety parity).
    const firstSnapshot = this.store.getRunSnapshot(first.runId);
    if (firstSnapshot?.intelligence) {
      const snapshots=toRerun.map((run)=>this.store.getRunSnapshot(run.runId));
      if (snapshots.some((snapshot)=>!snapshot?.intelligence)) throw new ConflictError("Learning batch snapshot is missing");
      const retry=this.store.createBatchAndRuns({
        projectId:first.projectId,targetId:first.targetId,scenarioId:first.scenarioId,presetId:first.presetId,mode:first.mode,
        idempotencyKey:null,payloadHash:sha256Buffer(JSON.stringify(toRerun.map((run)=>run.runId))),
        runs:snapshots.map((snapshot)=>({profileId:snapshot!.profile.id,isolatedBranch:(snapshot!.intelligence?.branches??1)>1,
          snapshotJson:JSON.stringify({...snapshot!,createdAt:new Date().toISOString()})})),
      });
      return {sourceBatchId:batchId,newBatchId:retry.batch.batchId,rerunCount:retry.runs.length,
        skippedPassedCount:summary.passed,runs:retry.runs};
    }
    const result = this.startRunBatch(
      {
        projectId: first.projectId,
        scenarioId: first.scenarioId,
        presetId: first.presetId,
        goal: firstSnapshot?.scenario.goal,
        profileIds: [...new Set(toRerun.map((r) => r.profileId))],
        buildVersion: firstSnapshot?.buildVersion,
      },
      firstSnapshot
        ? {
            // Legacy snapshots without modelConfig stay on their safe
            // manifest/fake derivation instead of resolving mutable Studio.
            frozenModelConfig: frozenConfigFromSnapshot(firstSnapshot.manifest, firstSnapshot.modelConfig),
            frozenGuidance: firstSnapshot,
            frozenPreset: firstSnapshot.preset,
            frozenAnalysisCacheKey: firstSnapshot.analysisCacheKey ?? null,
            frozenLearningClock: firstSnapshot.preset.pauseGameClockDuringDecision === true,
            testPlan: firstSnapshot.testPlan,
          }
        : {},
    );
    return {
      sourceBatchId: batchId,
      newBatchId: result.batchId,
      rerunCount: result.runs.length,
      skippedPassedCount: summary.passed,
      runs: result.runs,
    };
  }

  exportBatchMarkdown(batchId: string): {
    batchId: string;
    verdict: string;
    markdown: string;
  } {
    const summary = this.getBatchSummary(batchId);
    const lines: string[] = [
      `# Batch Report: \`${summary.batchId}\``,
      "",
      `- **Overall verdict:** \`${summary.verdict}\``,
      `- **Runs:** ${summary.total} (passed: ${summary.passed}, failed: ${summary.failed}, partial: ${summary.partial}, cancelled: ${summary.cancelled}, inconclusive: ${summary.inconclusive}, active: ${summary.running + summary.queued})`,
      "",
      "| Run ID | Profile | Scenario | State | Verdict | Duration (ms) | Findings |",
      "|---|---|---|---|---|---:|---:|",
    ];
    for (const r of summary.runs) {
      const findings = this.store.countFindings(r.runId);
      lines.push(
        `| \`${r.runId}\` | ${r.profileId} | ${r.scenarioId} | ${r.state} | ${r.verdict ?? "—"} | ${r.elapsedWallMs} | ${findings} |`,
      );
    }
    lines.push("");
    return { batchId: summary.batchId, verdict: summary.verdict, markdown: lines.join("\n") };
  }

  selectRegressionSuite(input: {
    projectId: string;
    buildDigest: string;
    baselineDigest?: string | null;
    scenarios: Array<{ id: string; tags?: string[] }>;
    changedTags?: string[];
    sharedEngineChanged?: boolean;
  }): {
    mode: "affected" | "full";
    reason: string;
    selectedScenarioIds: string[];
    skippedScenarioIds: string[];
  } {
    const allIds = input.scenarios.map((s) => s.id);
    if (!input.baselineDigest || input.sharedEngineChanged) {
      return {
        mode: "full",
        reason: input.sharedEngineChanged
          ? "Shared engine or control change detected; expanding to full regression"
          : "No baseline build digest available; running full regression",
        selectedScenarioIds: allIds,
        skippedScenarioIds: [],
      };
    }
    const baselineCoverage = this.store.listCoverageRecords(input.projectId, input.baselineDigest);
    if (baselineCoverage.length === 0) {
      return {
        mode: "full",
        reason: "Baseline build has no coverage records; running full regression",
        selectedScenarioIds: allIds,
        skippedScenarioIds: [],
      };
    }
    const changedTagSet = new Set(input.changedTags ?? []);
    if (changedTagSet.size === 0) {
      return {
        mode: "full",
        reason: "Change scope is unspecified; falling back to full regression",
        selectedScenarioIds: allIds,
        skippedScenarioIds: [],
      };
    }
    const failedInBaseline = new Set(
      baselineCoverage
        .filter((c) => c.status === "failed" || c.status === "partial" || c.status === "stale")
        .map((c) => c.scenarioId),
    );
    const selected: string[] = [];
    const skipped: string[] = [];
    for (const s of input.scenarios) {
      const hasChangedTag = (s.tags ?? []).some((t) => changedTagSet.has(t));
      if (hasChangedTag || failedInBaseline.has(s.id)) {
        selected.push(s.id);
      } else {
        skipped.push(s.id);
      }
    }
    if (selected.length === 0) {
      return {
        mode: "full",
        reason: "No scenarios matched changed tags; falling back to full regression to avoid false confidence",
        selectedScenarioIds: allIds,
        skippedScenarioIds: [],
      };
    }
    return {
      mode: "affected",
      reason: `Selected ${selected.length}/${allIds.length} scenarios matching changed tags or prior failures`,
      selectedScenarioIds: selected,
      skippedScenarioIds: skipped,
    };
  }

  toolVersion(): string {
    return TOOL_VERSION;
  }
}
