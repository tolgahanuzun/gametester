import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Finding } from "../contracts/finding.js";
import type { Batch, Run, RunState, StopReason, Verdict } from "../contracts/run.js";
import { ConflictError, InvalidInputError } from "../contracts/errors.js";
import { isRunSnapshot, type RunSnapshot } from "../contracts/snapshot.js";
import { assertRunInvariant, assertTransition } from "./state-machine.js";
import { CostLedger } from "./cost-ledger.js";

export type ArtifactKind =
  | "thumbnail"
  | "issue_png"
  | "trace"
  | "report"
  | "manifest"
  | "timeline"
  | "replay"
  | "zip";

export interface ArtifactRecord {
  artifactId: string;
  runId: string;
  kind: ArtifactKind;
  relPath: string;
  mime: string;
  bytes: number;
  sha256: string;
  createdAt: string;
}

export interface CreateBatchAndRunInput {
  projectId: string;
  targetId: string;
  scenarioId: string;
  presetId: string;
  profileId: string;
  mode: "smoke" | "replay" | "explore";
  idempotencyKey?: string | null;
  payloadHash: string;
  /** Immutable run snapshot captured at start_run (stored atomically with the run). */
  snapshotJson?: string;
}

export interface CreateBatchAndRunsInput extends Omit<CreateBatchAndRunInput, "profileId" | "snapshotJson"> {
  runs: Array<{ profileId: string; snapshotJson: string; isolatedBranch?: boolean }>;
}

export class LeaseLostError extends Error {
  readonly code = "conflict";
  constructor(runId: string) {
    super(`Lease lost for run ${runId}`);
    this.name = "LeaseLostError";
  }
}

export class RunNotFoundError extends InvalidInputError {
  constructor(runId: string) {
    super(`Unknown run: ${runId}`);
    this.name = "RunNotFoundError";
  }
}

export interface LeaseFence {
  owner: string;
  generation: number;
}

export interface RunPatch {
  state?: RunState;
  verdict?: Verdict | null;
  stopReason?: StopReason | null;
  goalVerification?: Run["goalVerification"];
  leaseOwner?: string | null;
  leaseGeneration?: number;
  leaseExpiresAt?: string | null;
  lastCheckpointSeq?: number;
  elapsedWallMs?: number;
  actionsCount?: number;
  modelCallsCount?: number;
  startedAt?: string | null;
  finishedAt?: string | null;
  errorMessage?: string | null;
  cancelRequested?: boolean;
  mode?: "smoke" | "replay" | "explore";
  profileId?: string;
}

type Row = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}

function numOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function rowToBatch(row: Row): Batch {
  return {
    batchId: str(row["batch_id"]),
    projectId: str(row["project_id"]),
    targetId: str(row["target_id"]),
    scenarioId: str(row["scenario_id"]),
    presetId: str(row["preset_id"]),
    idempotencyKey: strOrNull(row["idempotency_key"]),
    payloadHash: str(row["payload_hash"]),
    createdAt: str(row["created_at"]),
  };
}

function rowToRun(row: Row): Run {
  return {
    runId: str(row["run_id"]),
    batchId: str(row["batch_id"]),
    projectId: str(row["project_id"]),
    targetId: str(row["target_id"]),
    scenarioId: str(row["scenario_id"]),
    presetId: str(row["preset_id"]),
    profileId: str(row["profile_id"]),
    mode: (str(row["mode"]) || "smoke") as Run["mode"],
    state: str(row["state"]) as RunState,
    verdict: (row["verdict"] === null || row["verdict"] === undefined ? null : str(row["verdict"])) as Verdict | null,
    stopReason: (row["stop_reason"] === null || row["stop_reason"] === undefined
      ? null
      : str(row["stop_reason"])) as StopReason | null,
    goalVerification: (row["goal_verification"] === null || row["goal_verification"] === undefined
      ? null
      : str(row["goal_verification"])) as Run["goalVerification"],
    leaseOwner: strOrNull(row["lease_owner"]),
    leaseGeneration: num(row["lease_generation"]),
    lastCheckpointSeq: num(row["last_checkpoint_seq"]),
    elapsedWallMs: num(row["elapsed_wall_ms"]),
    actionsCount: num(row["actions_count"]),
    modelCallsCount: num(row["model_calls_count"]),
    artifactBytes: num(row["artifact_bytes"]),
    startedAt: strOrNull(row["started_at"]),
    finishedAt: strOrNull(row["finished_at"]),
    createdAt: str(row["created_at"]),
    errorMessage: strOrNull(row["error_message"]),
    cancelRequested: num(row["cancel_requested"]) === 1,
  };
}

function rowToArtifact(row: Row): ArtifactRecord {
  return {
    artifactId: str(row["artifact_id"]),
    runId: str(row["run_id"]),
    kind: str(row["kind"]) as ArtifactKind,
    relPath: str(row["rel_path"]),
    mime: str(row["mime"]),
    bytes: num(row["bytes"]),
    sha256: str(row["sha256"]),
    createdAt: str(row["created_at"]),
  };
}

/**
 * SQLite-backed RunStore (node:sqlite, WAL mode). Implements batch/run/finding/
 * artifact persistence, idempotency conflict detection, profile-scoped leases
 * with generation fencing, and crash recovery of expired leases.
 */
export class RunStore {
  readonly db: DatabaseSync;
  readonly costLedger: CostLedger;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
    this.costLedger = new CostLedger(this.db);
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS batches (
        batch_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        preset_id TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES batches(batch_id),
        profile_id TEXT NOT NULL,
        isolated_branch INTEGER NOT NULL DEFAULT 0,
        learning_pending INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'smoke',
        state TEXT NOT NULL,
        verdict TEXT,
        stop_reason TEXT,
        goal_verification TEXT,
        lease_owner TEXT,
        lease_generation INTEGER NOT NULL DEFAULT 0,
        lease_expires_at TEXT,
        last_checkpoint_seq INTEGER NOT NULL DEFAULT 0,
        elapsed_wall_ms INTEGER NOT NULL DEFAULT 0,
        actions_count INTEGER NOT NULL DEFAULT 0,
        model_calls_count INTEGER NOT NULL DEFAULT 0,
        artifact_bytes INTEGER NOT NULL DEFAULT 0,
        started_at TEXT,
        finished_at TEXT,
        error_message TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS intelligence_branch_start (
        batch_id TEXT PRIMARY KEY REFERENCES batches(batch_id), fingerprint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_snapshots (
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS findings (
        finding_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        class TEXT NOT NULL,
        severity TEXT NOT NULL,
        confidence TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        kind TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        mime TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workers (
        worker_id TEXT PRIMARY KEY,
        pid INTEGER,
        started_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS test_plans (
        plan_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        name TEXT NOT NULL,
        workflow TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS coverage_records (
        coverage_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        build_digest TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        level_id TEXT NOT NULL DEFAULT '',
        device_profile TEXT NOT NULL,
        status TEXT NOT NULL,
        run_id TEXT,
        duration_ms INTEGER,
        recorded_at TEXT NOT NULL,
        UNIQUE(project_id, build_digest, scenario_id, level_id, device_profile)
      );
      CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state);
      CREATE INDEX IF NOT EXISTS idx_runs_profile_state ON runs(profile_id, state);
      CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(run_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);
      CREATE INDEX IF NOT EXISTS idx_test_plans_project ON test_plans(project_id);
      CREATE INDEX IF NOT EXISTS idx_coverage_project_build ON coverage_records(project_id, build_digest);
    `);
    // Backward-compatible additive migration for databases created before
    // goalVerification was separated from stopReason/verdict.
    const columns = this.db.prepare("PRAGMA table_info(runs)").all() as Array<{ name?: unknown }>;
    if (!columns.some((c) => c.name === "isolated_branch")) {
      // Two workers may race to upgrade the same local database.
      try { this.db.exec("ALTER TABLE runs ADD COLUMN isolated_branch INTEGER NOT NULL DEFAULT 0"); }
      catch (error) {
        if (!(this.db.prepare("PRAGMA table_info(runs)").all() as Row[]).some(c=>c["name"]==="isolated_branch")) throw error;
      }
    }
    if (!columns.some((c) => c.name === "learning_pending")) {
      try { this.db.exec("ALTER TABLE runs ADD COLUMN learning_pending INTEGER NOT NULL DEFAULT 0"); }
      catch (error) {
        if (!(this.db.prepare("PRAGMA table_info(runs)").all() as Row[]).some(c=>c["name"]==="learning_pending")) throw error;
      }
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS runs_learning_pending ON runs(state, finished_at) WHERE learning_pending=1;");
    if (!columns.some((c) => c.name === "goal_verification")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN goal_verification TEXT");
    }
  }

  saveTestPlan(input: {
    planId?: string;
    projectId: string;
    name: string;
    workflow: "quick_check" | "regression" | "ai_explore";
    config: Record<string, unknown>;
  }): {
    planId: string;
    projectId: string;
    version: number;
    name: string;
    workflow: "quick_check" | "regression" | "ai_explore";
    config: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  } {
    return this.withTransaction(() => {
      const now = new Date().toISOString();
      const existing = input.planId ? this.getTestPlan(input.planId) : null;
      const planId = existing?.planId ?? input.planId ?? newId("pln");
      const version = existing ? existing.version + 1 : 1;
      const createdAt = existing?.createdAt ?? now;
      const configJson = JSON.stringify(input.config);
      if (existing) {
        this.db
          .prepare(
            `UPDATE test_plans SET version = ?, name = ?, workflow = ?, config_json = ?, updated_at = ?
             WHERE plan_id = ?`,
          )
          .run(version, input.name, input.workflow, configJson, now, planId);
      } else {
        this.db
          .prepare(
            `INSERT INTO test_plans (plan_id, project_id, version, name, workflow, config_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(planId, input.projectId, version, input.name, input.workflow, configJson, createdAt, now);
      }
      return {
        planId,
        projectId: input.projectId,
        version,
        name: input.name,
        workflow: input.workflow,
        config: input.config,
        createdAt,
        updatedAt: now,
      };
    });
  }

  getTestPlan(planId: string): {
    planId: string;
    projectId: string;
    version: number;
    name: string;
    workflow: "quick_check" | "regression" | "ai_explore";
    config: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  } | null {
    const row = this.db.prepare("SELECT * FROM test_plans WHERE plan_id = ?").get(planId) as Row | undefined;
    if (!row) return null;
    return {
      planId: str(row["plan_id"]),
      projectId: str(row["project_id"]),
      version: num(row["version"]),
      name: str(row["name"]),
      workflow: str(row["workflow"]) as "quick_check" | "regression" | "ai_explore",
      config: JSON.parse(str(row["config_json"]) || "{}") as Record<string, unknown>,
      createdAt: str(row["created_at"]),
      updatedAt: str(row["updated_at"]),
    };
  }

  listTestPlans(projectId: string): Array<{
    planId: string;
    projectId: string;
    version: number;
    name: string;
    workflow: "quick_check" | "regression" | "ai_explore";
    config: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  }> {
    const rows = this.db
      .prepare("SELECT * FROM test_plans WHERE project_id = ? ORDER BY updated_at DESC")
      .all(projectId) as Row[];
    return rows.map((row) => ({
      planId: str(row["plan_id"]),
      projectId: str(row["project_id"]),
      version: num(row["version"]),
      name: str(row["name"]),
      workflow: str(row["workflow"]) as "quick_check" | "regression" | "ai_explore",
      config: JSON.parse(str(row["config_json"]) || "{}") as Record<string, unknown>,
      createdAt: str(row["created_at"]),
      updatedAt: str(row["updated_at"]),
    }));
  }

  upsertCoverageRecord(input: {
    projectId: string;
    buildDigest: string;
    scenarioId: string;
    levelId?: string;
    deviceProfile: string;
    status: "never_tested" | "skipped" | "changed" | "passed" | "failed" | "partial" | "cancelled" | "stale";
    runId?: string | null;
    durationMs?: number | null;
  }): void {
    const levelId = input.levelId ?? "";
    const now = new Date().toISOString();
    const id = newId("cov");
    this.db
      .prepare(
        `INSERT INTO coverage_records (coverage_id, project_id, build_digest, scenario_id, level_id, device_profile, status, run_id, duration_ms, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, build_digest, scenario_id, level_id, device_profile)
         DO UPDATE SET status = excluded.status, run_id = excluded.run_id, duration_ms = excluded.duration_ms, recorded_at = excluded.recorded_at`,
      )
      .run(
        id,
        input.projectId,
        input.buildDigest,
        input.scenarioId,
        levelId,
        input.deviceProfile,
        input.status,
        input.runId ?? null,
        input.durationMs ?? null,
        now,
      );
  }

  listCoverageRecords(projectId: string, buildDigest?: string): Array<{
    coverageId: string;
    projectId: string;
    buildDigest: string;
    scenarioId: string;
    levelId: string;
    deviceProfile: string;
    status: string;
    runId: string | null;
    durationMs: number | null;
    recordedAt: string;
  }> {
    const rows = (buildDigest
      ? this.db
          .prepare("SELECT * FROM coverage_records WHERE project_id = ? AND build_digest = ? ORDER BY scenario_id ASC, device_profile ASC")
          .all(projectId, buildDigest)
      : this.db
          .prepare("SELECT * FROM coverage_records WHERE project_id = ? ORDER BY recorded_at DESC")
          .all(projectId)) as Row[];
    return rows.map((row) => ({
      coverageId: str(row["coverage_id"]),
      projectId: str(row["project_id"]),
      buildDigest: str(row["build_digest"]),
      scenarioId: str(row["scenario_id"]),
      levelId: str(row["level_id"]),
      deviceProfile: str(row["device_profile"]),
      status: str(row["status"]),
      runId: strOrNull(row["run_id"]),
      durationMs: numOrNull(row["duration_ms"]),
      recordedAt: str(row["recorded_at"]),
    }));
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore rollback error */
      }
      throw err;
    }
  }

  private assertFence(runId: string, fence: LeaseFence): void {
    const row = this.db
      .prepare("SELECT lease_owner, lease_generation FROM runs WHERE run_id = ?")
      .get(runId) as Row | undefined;
    if (!row) throw new RunNotFoundError(runId);
    if (
      strOrNull(row["lease_owner"]) !== fence.owner ||
      num(row["lease_generation"]) !== fence.generation
    ) {
      throw new LeaseLostError(runId);
    }
  }

  private getRunRow(runId: string): Row | undefined {
    const row = this.db
      .prepare(
        `SELECT r.*, b.project_id AS project_id, b.target_id AS target_id,
                b.scenario_id AS scenario_id, b.preset_id AS preset_id
         FROM runs r JOIN batches b ON b.batch_id = r.batch_id
         WHERE r.run_id = ?`,
      )
      .get(runId);
    return row ? (row as Row) : undefined;
  }

  nextUnqueuedLearning(): Run|null {
    const row=this.db.prepare(`SELECT run_id FROM runs WHERE learning_pending=1 AND state IN
      ('completed','blocked','failed','cancelled','interrupted') ORDER BY finished_at LIMIT 1`).get();
    return typeof row?.run_id==="string"?this.getRun(row.run_id):null;
  }

  markLearningQueued(runId:string):void {
    this.db.prepare("UPDATE runs SET learning_pending=0 WHERE run_id=?").run(runId);
  }

  confirmBranchStart(batchId:string, fingerprint:string): boolean {
    return this.withTransaction(()=>{
      this.db.prepare("INSERT OR IGNORE INTO intelligence_branch_start(batch_id,fingerprint) VALUES (?,?)").run(batchId,fingerprint);
      const row=this.db.prepare("SELECT fingerprint FROM intelligence_branch_start WHERE batch_id=?").get(batchId);
      return row?.fingerprint===fingerprint;
    });
  }

  private insertRun(input: {
    batchId: string;
    profileId: string;
    mode: "smoke" | "replay" | "explore";
    runId?: string;
    createdAt: string;
    snapshotJson?: string;
    isolatedBranch?: boolean;
  }): Run {
    const runId = input.runId ?? newId("run");
    const parses = input.snapshotJson ? (JSON.parse(input.snapshotJson) as RunSnapshot) : null;
    this.db
      .prepare(
        `INSERT INTO runs (run_id, batch_id, profile_id, mode, state, verdict, stop_reason,
                           lease_generation, created_at, isolated_branch, learning_pending)
         VALUES (?, ?, ?, ?, 'queued', NULL, NULL, 0, ?, ?, ?)`,
      )
      .run(runId, input.batchId, input.profileId, input.mode, input.createdAt, input.isolatedBranch?1:0, parses?.intelligence?.learn?1:0);
    if (input.snapshotJson !== undefined) {
      this.db
        .prepare(
          `INSERT INTO run_snapshots (run_id, snapshot_json, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(runId, input.snapshotJson, input.createdAt);
      this.costLedger.initialize(runId, input.snapshotJson);
    }
    return this.getRun(runId)!;
  }

  createBatchAndRun(input: CreateBatchAndRunInput): {
    batch: Batch;
    run: Run;
    created: boolean;
  } {
    const result = this.createBatchAndRuns({
      ...input,
      runs: [{ profileId: input.profileId, snapshotJson: input.snapshotJson ?? "" }],
    });
    return { batch: result.batch, run: result.runs[0]!, created: result.created };
  }

  createBatchAndRuns(input: CreateBatchAndRunsInput): {
    batch: Batch;
    runs: Run[];
    created: boolean;
  } {
    if (input.runs.length === 0) throw new InvalidInputError("At least one run is required");
    return this.withTransaction(() => {
      const nowIso = new Date().toISOString();
      if (input.idempotencyKey) {
        const existing = this.db
          .prepare("SELECT * FROM batches WHERE idempotency_key = ?")
          .get(input.idempotencyKey) as Row | undefined;
        if (existing) {
          if (str(existing["payload_hash"]) !== input.payloadHash) {
            throw new ConflictError(
              `Idempotency key conflict: ${input.idempotencyKey} was used with a different payload`,
            );
          }
          const batch = rowToBatch(existing);
          const rows = this.db
            .prepare(
              `SELECT r.*, b.project_id AS project_id, b.target_id AS target_id,
                      b.scenario_id AS scenario_id, b.preset_id AS preset_id
               FROM runs r JOIN batches b ON b.batch_id = r.batch_id
               WHERE r.batch_id = ? ORDER BY r.rowid ASC`,
            )
            .all(batch.batchId) as Row[];
          const runs = rows.map(rowToRun);
          if (runs.length === 0) {
            const first = input.runs[0]!;
            runs.push(this.insertRun({
              batchId: batch.batchId,
              profileId: first.profileId,
              mode: input.mode,
              createdAt: nowIso,
              snapshotJson: first.snapshotJson || undefined,
              isolatedBranch: first.isolatedBranch,
            }));
          }
          return { batch, runs, created: false };
        }
      }
      const batchId = newId("bat");
      this.db
        .prepare(
          `INSERT INTO batches (batch_id, project_id, target_id, scenario_id, preset_id,
                                idempotency_key, payload_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          batchId,
          input.projectId,
          input.targetId,
          input.scenarioId,
          input.presetId,
          input.idempotencyKey ?? null,
          input.payloadHash,
          nowIso,
        );
      const runs = input.runs.map((run) => this.insertRun({
        batchId,
        profileId: run.profileId,
        mode: input.mode,
        createdAt: nowIso,
        snapshotJson: run.snapshotJson || undefined,
        isolatedBranch: run.isolatedBranch,
      }));
      const batch = rowToBatch(
        this.db.prepare("SELECT * FROM batches WHERE batch_id = ?").get(batchId) as Row,
      );
      return { batch, runs, created: true };
    });
  }

  getRun(runId: string): Run | null {
    const row = this.getRunRow(runId);
    return row ? rowToRun(row) : null;
  }

  /** Raw snapshot JSON captured at start_run, or null when absent. */
  getRunSnapshotJson(runId: string): string | null {
    const row = this.db
      .prepare("SELECT snapshot_json FROM run_snapshots WHERE run_id = ?")
      .get(runId) as Row | undefined;
    if (!row) return null;
    return typeof row["snapshot_json"] === "string" ? row["snapshot_json"] : null;
  }

  /** Immutable run snapshot captured at start_run, or null when absent/invalid. */
  getRunSnapshot(runId: string): RunSnapshot | null {
    const json = this.getRunSnapshotJson(runId);
    if (json === null) return null;
    try {
      const parsed: unknown = JSON.parse(json);
      return isRunSnapshot(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  requireRun(runId: string): Run {
    const run = this.getRun(runId);
    if (!run) throw new RunNotFoundError(runId);
    return run;
  }

  listRuns(options: { limit?: number } = {}): Run[] {
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    const rows = this.db
      .prepare(
        `SELECT r.*, b.project_id AS project_id, b.target_id AS target_id,
                b.scenario_id AS scenario_id, b.preset_id AS preset_id
         FROM runs r JOIN batches b ON b.batch_id = r.batch_id
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map(rowToRun);
  }

  listRunsByBatch(batchId: string): Run[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, b.project_id AS project_id, b.target_id AS target_id,
                b.scenario_id AS scenario_id, b.preset_id AS preset_id
         FROM runs r JOIN batches b ON b.batch_id = r.batch_id
         WHERE r.batch_id = ?
         ORDER BY r.created_at ASC, r.rowid ASC`,
      )
      .all(batchId) as Row[];
    return rows.map(rowToRun);
  }

  updateRun(runId: string, patch: RunPatch, fence?: LeaseFence): Run {
    return this.withTransaction(() => {
      if (fence) this.assertFence(runId, fence);
      const current = this.requireRun(runId);
      const nextState = patch.state ?? current.state;
      if (nextState !== current.state) assertTransition(current.state, nextState);
      const nextVerdict = patch.verdict !== undefined ? patch.verdict : current.verdict;
      const nextStopReason = patch.stopReason !== undefined ? patch.stopReason : current.stopReason;
      const nextGoalVerification = patch.goalVerification !== undefined ? patch.goalVerification : current.goalVerification;
      assertRunInvariant({
        state: nextState,
        verdict: nextVerdict,
        stopReason: nextStopReason,
        goalVerification: nextGoalVerification ?? null,
      });

      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      const set = (col: string, value: string | number | null) => {
        sets.push(`${col} = ?`);
        params.push(value);
      };
      if (patch.state !== undefined) set("state", patch.state);
      if (patch.verdict !== undefined) set("verdict", patch.verdict);
      if (patch.stopReason !== undefined) set("stop_reason", patch.stopReason);
      if (patch.goalVerification !== undefined) set("goal_verification", patch.goalVerification);
      if (patch.leaseOwner !== undefined) set("lease_owner", patch.leaseOwner);
      if (patch.leaseGeneration !== undefined) set("lease_generation", patch.leaseGeneration);
      if (patch.leaseExpiresAt !== undefined) set("lease_expires_at", patch.leaseExpiresAt);
      if (patch.lastCheckpointSeq !== undefined) set("last_checkpoint_seq", patch.lastCheckpointSeq);
      if (patch.elapsedWallMs !== undefined) set("elapsed_wall_ms", patch.elapsedWallMs);
      if (patch.actionsCount !== undefined) set("actions_count", patch.actionsCount);
      if (patch.modelCallsCount !== undefined) set("model_calls_count", patch.modelCallsCount);
      if (patch.startedAt !== undefined) set("started_at", patch.startedAt);
      if (patch.finishedAt !== undefined) set("finished_at", patch.finishedAt);
      if (patch.errorMessage !== undefined) set("error_message", patch.errorMessage);
      if (patch.cancelRequested !== undefined) set("cancel_requested", patch.cancelRequested ? 1 : 0);
      if (patch.mode !== undefined) set("mode", patch.mode);
      if (patch.profileId !== undefined) set("profile_id", patch.profileId);
      if (sets.length > 0) {
        params.push(runId);
        this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE run_id = ?`).run(...params);
      }
      return this.requireRun(runId);
    });
  }

  /**
   * Claim the oldest queued run whose profile is not locked by another active
   * run. Increments lease_generation for fencing.
   */
  claimNextRun(
    owner: string,
    leaseTtlMs: number,
    nowMs: number = Date.now(),
  ): Run | null {
    return this.withTransaction(() => {
      const nowIso = new Date(nowMs).toISOString();
      // Queued runs with pending cancel become cancelled immediately.
      this.db
        .prepare(
          `           UPDATE runs SET state='cancelled', verdict='partial', stop_reason='user_cancel',
                           goal_verification='not_verified',
                           finished_at=?, lease_owner=NULL, lease_expires_at=NULL
           WHERE state='queued' AND cancel_requested=1`,
        )
        .run(nowIso);

      const candidate = this.db
        .prepare(
          `SELECT r.run_id AS run_id, r.profile_id AS profile_id
           FROM runs r
           WHERE r.state = 'queued' AND r.cancel_requested = 0
             AND NOT EXISTS (
               SELECT 1 FROM runs r2
               WHERE r2.profile_id = r.profile_id AND r2.run_id != r.run_id
                 AND r2.isolated_branch = 0 AND r.isolated_branch = 0
                 AND r2.state IN ('preparing','running','collecting')
                 AND r2.lease_expires_at IS NOT NULL AND r2.lease_expires_at > ?
             )
           ORDER BY r.created_at ASC, r.rowid ASC LIMIT 1`,
        )
        .get(nowIso) as Row | undefined;
      if (!candidate) return null;
      const runId = str(candidate["run_id"]);
      const expiresIso = new Date(nowMs + leaseTtlMs).toISOString();
      const result = this.db
        .prepare(
          `UPDATE runs
           SET state='preparing', lease_owner=?, lease_generation = lease_generation + 1,
               lease_expires_at=?, started_at=COALESCE(started_at, ?)
           WHERE run_id=? AND state='queued'`,
        )
        .run(owner, expiresIso, nowIso, runId);
      if (Number(result.changes) !== 1) return null;
      return this.requireRun(runId);
    });
  }

  renewLease(runId: string, owner: string, generation: number, leaseTtlMs: number, nowMs: number = Date.now()): boolean {
    const expiresIso = new Date(nowMs + leaseTtlMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE runs SET lease_expires_at=?
         WHERE run_id=? AND lease_owner=? AND lease_generation=?
           AND state IN ('preparing','running','collecting')`,
      )
      .run(expiresIso, runId, owner, generation);
    return Number(result.changes) === 1;
  }

  releaseLease(runId: string, owner: string, generation: number): void {
    this.db
      .prepare(
        `UPDATE runs SET lease_owner=NULL, lease_expires_at=NULL
         WHERE run_id=? AND lease_owner=? AND lease_generation=?`,
      )
      .run(runId, owner, generation);
  }

  /** Mark active runs whose lease expired as interrupted (worker_lost). */
  recoverExpiredLeases(nowMs: number = Date.now()): Run[] {
    return this.withTransaction(() => {
      const nowIso = new Date(nowMs).toISOString();
      const rows = this.db
        .prepare(
          `SELECT run_id, actions_count FROM runs
           WHERE state IN ('preparing','running','collecting')
             AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
        )
        .all(nowIso) as Row[];
      const recovered: Run[] = [];
      for (const row of rows) {
        const runId = str(row["run_id"]);
        const verdict: Verdict = "partial";
        this.db
          .prepare(
            `UPDATE runs
             SET state='interrupted', verdict=?, stop_reason='worker_lost', goal_verification='not_verified',
                 finished_at=?, error_message='worker_lost: lease expired', lease_owner=NULL, lease_expires_at=NULL,
                 lease_generation = lease_generation + 1
             WHERE run_id=? AND state IN ('preparing','running','collecting')`,
          )
          .run(verdict, nowIso, runId);
        const run = this.requireRun(runId);
        assertRunInvariant(run);
        recovered.push(run);
      }
      return recovered;
    });
  }

  requestCancel(runId: string): { run: Run; alreadyTerminal: boolean } {
    return this.withTransaction(() => {
      const current = this.requireRun(runId);
      if (["completed", "blocked", "failed", "cancelled", "interrupted"].includes(current.state)) {
        return { run: current, alreadyTerminal: true };
      }
      const nowIso = new Date().toISOString();
      if (current.state === "queued") {
        this.db
          .prepare(
            `UPDATE runs SET cancel_requested=1, state='cancelled', verdict='partial',
                             stop_reason='user_cancel', goal_verification='not_verified',
                             finished_at=?, lease_owner=NULL, lease_expires_at=NULL
             WHERE run_id=?`,
          )
          .run(nowIso, runId);
        return { run: this.requireRun(runId), alreadyTerminal: false };
      }
      this.db.prepare("UPDATE runs SET cancel_requested=1 WHERE run_id=?").run(runId);
      return { run: this.requireRun(runId), alreadyTerminal: false };
    });
  }

  isCancelRequested(runId: string): boolean {
    const row = this.db.prepare("SELECT cancel_requested FROM runs WHERE run_id=?").get(runId) as Row | undefined;
    return row ? num(row["cancel_requested"]) === 1 : false;
  }

  registerWorker(workerId: string, pid: number): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workers (worker_id, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET pid=excluded.pid, heartbeat_at=excluded.heartbeat_at`,
      )
      .run(workerId, pid, nowIso, nowIso);
  }

  heartbeatWorker(workerId: string, nowMs: number = Date.now()): void {
    this.db
      .prepare("UPDATE workers SET heartbeat_at=? WHERE worker_id=?")
      .run(new Date(nowMs).toISOString(), workerId);
  }

  removeWorker(workerId: string): void {
    this.db.prepare("DELETE FROM workers WHERE worker_id=?").run(workerId);
  }

  listLiveWorkers(ttlMs = 5000, nowMs: number = Date.now()): Array<{ workerId: string; pid: number | null; heartbeatAt: string }> {
    const cutoff = new Date(nowMs - ttlMs).toISOString();
    const rows = this.db
      .prepare("SELECT worker_id, pid, heartbeat_at FROM workers WHERE heartbeat_at >= ? ORDER BY heartbeat_at DESC")
      .all(cutoff) as Row[];
    return rows.map((r) => ({
      workerId: str(r["worker_id"]),
      pid: numOrNull(r["pid"]),
      heartbeatAt: str(r["heartbeat_at"]),
    }));
  }

  hasLiveWorker(ttlMs = 5000, nowMs: number = Date.now()): boolean {
    return this.listLiveWorkers(ttlMs, nowMs).length > 0;
  }

  addFinding(finding: Finding, fence?: LeaseFence): void {
    this.withTransaction(() => {
      if (fence) this.assertFence(finding.runId, fence);
      this.db
        .prepare(
          `INSERT INTO findings (finding_id, run_id, class, severity, confidence, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          finding.findingId,
          finding.runId,
          finding.class,
          finding.severity,
          finding.confidence,
          JSON.stringify(finding),
          finding.createdAt,
        );
    });
  }

  upsertFinding(finding: Finding, fence?: LeaseFence): void {
    this.withTransaction(() => {
      if (fence) this.assertFence(finding.runId, fence);
      const updated = this.db
        .prepare(`UPDATE findings SET class = ?, severity = ?, confidence = ?, payload_json = ? WHERE finding_id = ? AND run_id = ?`)
        .run(finding.class, finding.severity, finding.confidence, JSON.stringify(finding), finding.findingId, finding.runId);
      if (Number(updated.changes) > 0) return;
      this.db
        .prepare(`INSERT INTO findings (finding_id, run_id, class, severity, confidence, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(finding.findingId, finding.runId, finding.class, finding.severity, finding.confidence, JSON.stringify(finding), finding.createdAt);
    });
  }

  listFindings(
    runId: string,
    options: { limit?: number; cursor?: string | null } = {},
  ): { findings: Finding[]; nextCursor: string | null } {
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    const cursorRowId = options.cursor ? Number(options.cursor) : 0;
    if (!Number.isFinite(cursorRowId) || cursorRowId < 0) {
      throw new InvalidInputError(`Invalid findings cursor: ${options.cursor}`);
    }
    const rows = this.db
      .prepare(
        `SELECT rowid AS _rowid, payload_json FROM findings
         WHERE run_id = ? AND rowid > ? ORDER BY rowid ASC LIMIT ?`,
      )
      .all(runId, cursorRowId, limit + 1) as Row[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const findings = page.map((r) => JSON.parse(str(r["payload_json"])) as Finding);
    const nextCursor = hasMore ? String(num(page[page.length - 1]!["_rowid"])) : null;
    return { findings, nextCursor };
  }

  countFindings(runId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM findings WHERE run_id=?").get(runId) as Row;
    return num(row["c"]);
  }

  private insertArtifactRow(input: {
    runId: string;
    kind: ArtifactKind;
    relPath: string;
    mime: string;
    bytes: number;
    sha256: string;
    artifactId?: string;
  }): ArtifactRecord {
    this.requireRun(input.runId);
    const artifactId = input.artifactId ?? newId("art");
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO artifacts (artifact_id, run_id, kind, rel_path, mime, bytes, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifactId,
        input.runId,
        input.kind,
        input.relPath,
        input.mime,
        input.bytes,
        input.sha256,
        createdAt,
      );
    this.db
      .prepare("UPDATE runs SET artifact_bytes = artifact_bytes + ? WHERE run_id = ?")
      .run(input.bytes, input.runId);
    return {
      artifactId,
      runId: input.runId,
      kind: input.kind,
      relPath: input.relPath,
      mime: input.mime,
      bytes: input.bytes,
      sha256: input.sha256,
      createdAt,
    };
  }

  addArtifact(
    input: {
      runId: string;
      kind: ArtifactKind;
      relPath: string;
      mime: string;
      bytes: number;
      sha256: string;
      artifactId?: string;
    },
    fence?: LeaseFence,
  ): ArtifactRecord {
    return this.withTransaction(() => {
      if (fence) this.assertFence(input.runId, fence);
      return this.insertArtifactRow(input);
    });
  }

  upsertArtifactByRelPath(
    input: {
      runId: string;
      kind: ArtifactKind;
      relPath: string;
      mime: string;
      bytes: number;
      sha256: string;
    },
    fence?: LeaseFence,
  ): ArtifactRecord {
    return this.withTransaction(() => {
      if (fence) this.assertFence(input.runId, fence);
      this.requireRun(input.runId);
      const existing = this.db
        .prepare("SELECT * FROM artifacts WHERE run_id=? AND rel_path=? ORDER BY rowid ASC LIMIT 1")
        .get(input.runId, input.relPath) as Row | undefined;
      if (existing) {
        const artifactId = str(existing["artifact_id"]);
        const delta = input.bytes - num(existing["bytes"]);
        this.db
          .prepare("UPDATE artifacts SET bytes=?, sha256=?, mime=?, kind=? WHERE artifact_id=?")
          .run(input.bytes, input.sha256, input.mime, input.kind, artifactId);
        this.db.prepare("UPDATE runs SET artifact_bytes = MAX(0, artifact_bytes + ?) WHERE run_id=?").run(delta, input.runId);
        return this.getArtifact(input.runId, artifactId)!;
      }
      return this.insertArtifactRow(input);
    });
  }

  getArtifact(runId: string, artifactId: string): ArtifactRecord | null {
    const row = this.db
      .prepare("SELECT * FROM artifacts WHERE run_id=? AND artifact_id=?")
      .get(runId, artifactId) as Row | undefined;
    return row ? rowToArtifact(row) : null;
  }

  listArtifacts(runId: string): ArtifactRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE run_id=? ORDER BY created_at ASC, rowid ASC")
      .all(runId) as Row[];
    return rows.map(rowToArtifact);
  }
}
