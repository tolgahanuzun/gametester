import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ActionExperienceSchema, KnowledgeSnapshotSchema, LearningReportSchema, LearningScopeSchema,
  LearningTerminalSchema, type ActionExperience, type KnowledgeSnapshot, type LearningReport,
  type LearningScope, type LearningTerminal,
} from "./contracts.js";
import { extractLessons, mergeLessons } from "./lessons.js";
import { computeTacticConfidence, computeTacticId, type TacticRecord, type TacticSignal } from "./tactics.js";

function scopeKey(scope: LearningScope): string {
  const { projectId, buildDigest, mapVersion } = LearningScopeSchema.parse(scope);
  return JSON.stringify([projectId, buildDigest, mapVersion]);
}

function empty(scope: LearningScope): KnowledgeSnapshot {
  return { schemaVersion: 1, scope, revision: 0, priorRevision: null, createdAt: null, lessons: [] };
}

type Row = Record<string, unknown>;
type Branch = { scope_key: string; mode: LearningTerminal["sourceMode"]; terminal: string | null; report: string | null };

/**
 * App-private SQLite database separate from run scheduling. The runner records
 * evidence here; a terminal job never changes the authoritative QA verdict.
 */
export class LearningStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    const root = path.resolve(dataDir);
    const directory = path.join(root, "intelligence");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(directory).isDirectory()) throw new Error("Invalid intelligence directory");
    const file = path.join(directory, "learning.sqlite");
    try {
      fs.closeSync(fs.openSync(file, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!fs.lstatSync(file).isFile()) throw new Error("Invalid learning database file");
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
      this.transaction(() => {
        const version = this.db.prepare("PRAGMA user_version").get() as Row;
        if (version.user_version !== 0 && version.user_version !== 1) {
          throw new Error("Unsupported learning database version");
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS learning_branches (
            run_id TEXT NOT NULL, branch_id TEXT NOT NULL, scope_key TEXT NOT NULL, mode TEXT NOT NULL,
            terminal TEXT, report TEXT, job_status TEXT, queued_at TEXT,
            PRIMARY KEY (run_id, branch_id)
          );
          CREATE INDEX IF NOT EXISTS learning_pending ON learning_branches(job_status, queued_at);
          CREATE TABLE IF NOT EXISTS learning_experience (
            run_id TEXT NOT NULL, branch_id TEXT NOT NULL, action_id TEXT NOT NULL, seq INTEGER NOT NULL,
            payload TEXT NOT NULL,
            PRIMARY KEY (run_id, branch_id, action_id), UNIQUE (run_id, branch_id, seq),
            FOREIGN KEY (run_id, branch_id) REFERENCES learning_branches(run_id, branch_id)
          );
          CREATE TABLE IF NOT EXISTS learning_revisions (
            scope_key TEXT NOT NULL, revision INTEGER NOT NULL, parent_revision INTEGER NOT NULL,
            snapshot TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY (scope_key, revision)
          );
          CREATE TABLE IF NOT EXISTS learning_heads (
            scope_key TEXT PRIMARY KEY, revision INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS learning_tactics (
            id TEXT PRIMARY KEY,
            scope_key TEXT NOT NULL,
            level_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            signature TEXT NOT NULL,
            rule_json TEXT NOT NULL,
            description TEXT NOT NULL,
            success_count INTEGER NOT NULL DEFAULT 0,
            fail_count INTEGER NOT NULL DEFAULT 0,
            confidence REAL NOT NULL DEFAULT 0.5,
            last_run_id TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS learning_tactics_scope ON learning_tactics(scope_key, level_key, confidence DESC);
          PRAGMA user_version=1;
        `);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
      throw error;
    }
  }

  private branch(runId: string, branchId: string): Branch | undefined {
    return this.db.prepare("SELECT scope_key, mode, terminal, report FROM learning_branches WHERE run_id=? AND branch_id=?")
      .get(runId, branchId) as Branch | undefined;
  }

  private bindBranch(scope: LearningScope, runId: string, branchId: string, mode: Branch["mode"]): Branch {
    const key = scopeKey(scope);
    const previous = this.branch(runId, branchId);
    if (previous) {
      if (previous.scope_key !== key || previous.mode !== mode) throw new Error("Learning branch identity changed");
      return previous;
    }
    this.db.prepare("INSERT INTO learning_branches (run_id, branch_id, scope_key, mode) VALUES (?, ?, ?, ?)")
      .run(runId, branchId, key, mode);
    return { scope_key: key, mode, terminal: null, report: null };
  }

  getSnapshot(scope: LearningScope, revision?: number): KnowledgeSnapshot {
    const key = scopeKey(scope);
    const head = this.db.prepare("SELECT revision FROM learning_heads WHERE scope_key=?").get(key) as Row | undefined;
    const selected = revision ?? (head?.revision as number | undefined) ?? 0;
    if (selected === 0) return empty(LearningScopeSchema.parse(scope));
    if (!Number.isSafeInteger(selected) || selected < 0) throw new Error("Invalid learning revision");
    const row = this.db.prepare("SELECT snapshot FROM learning_revisions WHERE scope_key=? AND revision=?")
      .get(key, selected) as Row | undefined;
    if (!row) throw new Error("Unknown learning revision for this project, build and map");
    const snapshot = KnowledgeSnapshotSchema.parse(JSON.parse(row.snapshot as string));
    if (scopeKey(snapshot.scope) !== key || snapshot.revision !== selected) {
      throw new Error("Stored learning revision identity mismatch");
    }
    return snapshot;
  }

  listRevisions(scope: LearningScope): Array<{ revision: number; priorRevision: number; createdAt: string }> {
    const rows = this.db.prepare(`
      SELECT revision, parent_revision, created_at FROM learning_revisions WHERE scope_key=? ORDER BY revision DESC
    `).all(scopeKey(scope)) as Row[];
    return rows.map((row) => ({
      revision: row.revision as number, priorRevision: row.parent_revision as number, createdAt: row.created_at as string,
    }));
  }

  activateRevision(scope: LearningScope, revision: number): KnowledgeSnapshot {
    return this.transaction(() => {
      const snapshot = this.getSnapshot(scope, revision);
      this.setHead(scopeKey(scope), snapshot.revision);
      return snapshot;
    });
  }

  private setHead(key: string, revision: number): void {
    this.db.prepare(`
      INSERT INTO learning_heads VALUES (?, ?) ON CONFLICT(scope_key) DO UPDATE SET revision=excluded.revision
    `).run(key, revision);
  }

  record(scope: LearningScope, evidence: ActionExperience): "recorded" | "duplicate" {
    const record = ActionExperienceSchema.parse(evidence);
    return this.transaction(() => {
      const branch = this.bindBranch(scope, record.runId, record.branchId, record.mode);
      const previous = this.db.prepare(
        "SELECT payload FROM learning_experience WHERE run_id=? AND branch_id=? AND action_id=?",
      ).get(record.runId, record.branchId, record.actionId) as Row | undefined;
      const encoded = JSON.stringify(record);
      if (previous) {
        if (previous.payload !== encoded) throw new Error("Conflicting payload for a recorded learning action");
        return "duplicate";
      }
      if (branch.terminal) throw new Error("Cannot append learning evidence to a terminal branch");
      this.db.prepare("INSERT INTO learning_experience VALUES (?, ?, ?, ?, ?)").run(
        record.runId, record.branchId, record.actionId, record.seq, encoded,
      );
      return "recorded";
    });
  }

  getExperiences(scope: LearningScope, runId: string, branchId: string): ActionExperience[] {
    const branch = this.branch(runId, branchId);
    if (!branch || branch.scope_key !== scopeKey(scope)) return [];
    const rows = this.db.prepare(`
      SELECT payload FROM learning_experience WHERE run_id=? AND branch_id=? ORDER BY seq
    `).all(runId, branchId) as Row[];
    return rows.map((row) => ActionExperienceSchema.parse(JSON.parse(row.payload as string)));
  }

  getReport(scope: LearningScope, runId: string, branchId: string): LearningReport | null {
    const branch = this.branch(runId, branchId);
    return branch?.scope_key === scopeKey(scope) && branch.report
      ? LearningReportSchema.parse(JSON.parse(branch.report)) : null;
  }

  /**
   * Upsert a reusable algorithmic tactic into the persistent scope pool.
   * Safe across both DOM-observed and canvas-inferred runs.
   */
  recordTactic(scope: LearningScope, runId: string, signal: TacticSignal): TacticRecord {
    const key = scopeKey(scope);
    const now = new Date().toISOString();
    const id = computeTacticId(key, signal.levelKey, signal.kind, signal.signature);
    const addSuccess = signal.outcome === "success" ? 1 : 0;
    const addFail = signal.outcome === "fail" ? 1 : 0;
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT success_count, fail_count FROM learning_tactics WHERE id=?",
      ).get(id) as Row | undefined;
      const successCount = ((existing?.success_count as number | undefined) ?? 0) + addSuccess;
      const failCount = ((existing?.fail_count as number | undefined) ?? 0) + addFail;
      const confidence = computeTacticConfidence(successCount, failCount);
      const ruleJson = JSON.stringify(signal.rule);
      const desc = signal.description.slice(0, 400);
      this.db.prepare(`
        INSERT INTO learning_tactics (
          id, scope_key, level_key, kind, signature, rule_json, description,
          success_count, fail_count, confidence, last_run_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          rule_json=excluded.rule_json,
          description=excluded.description,
          success_count=excluded.success_count,
          fail_count=excluded.fail_count,
          confidence=excluded.confidence,
          last_run_id=excluded.last_run_id,
          updated_at=excluded.updated_at
      `).run(
        id, key, signal.levelKey, signal.kind, signal.signature, ruleJson, desc,
        successCount, failCount, confidence, runId, now,
      );
      return {
        id, scopeKey: key, levelKey: signal.levelKey, kind: signal.kind,
        signature: signal.signature, rule: signal.rule, description: desc,
        successCount, failCount, confidence, lastRunId: runId, updatedAt: now,
      };
    });
  }

  /** List accumulated tactics for this game/build/map scope, ordered by confidence and usage. */
  listTactics(scope: LearningScope, limit = 300): TacticRecord[] {
    const key = scopeKey(scope);
    const max = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db.prepare(`
      SELECT id, scope_key, level_key, kind, signature, rule_json, description,
             success_count, fail_count, confidence, last_run_id, updated_at
      FROM learning_tactics
      WHERE scope_key=?
      ORDER BY confidence DESC, (success_count + fail_count) DESC, updated_at DESC
      LIMIT ?
    `).all(key, max) as Row[];
    return rows.map((row) => ({
      id: row.id as string,
      scopeKey: row.scope_key as string,
      levelKey: row.level_key as string,
      kind: row.kind as TacticRecord["kind"],
      signature: row.signature as string,
      rule: JSON.parse(row.rule_json as string) as Record<string, unknown>,
      description: row.description as string,
      successCount: row.success_count as number,
      failCount: row.fail_count as number,
      confidence: row.confidence as number,
      lastRunId: row.last_run_id as string,
      updatedAt: row.updated_at as string,
    }));
  }

  /** Close evidence intake and durably enqueue post-run learning. */
  queue(scope: LearningScope, terminal: LearningTerminal): LearningReport {
    const completion = LearningTerminalSchema.parse(terminal);
    const scopeData = LearningScopeSchema.parse(scope);
    return this.transaction(() => {
      const branch = this.bindBranch(scopeData, completion.runId, completion.branchId, completion.sourceMode);
      const encoded = JSON.stringify(completion);
      if (branch.terminal) {
        if (branch.terminal !== encoded) throw new Error("Conflicting terminal result for a learning branch");
        return LearningReportSchema.parse(JSON.parse(branch.report!));
      }
      this.getSnapshot(scopeData, completion.inputRevision);
      const records = this.getExperiences(scopeData, completion.runId, completion.branchId);
      if (records.some((record) => record.inputRevision !== undefined && record.inputRevision !== completion.inputRevision)) {
        throw new Error("Action evidence was recorded against a different frozen learning revision");
      }
      const report: LearningReport = {
        schemaVersion: 1, scope: scopeData, terminal: completion, status: "pending",
        evidenceRecords: records.length, observedRecords: records.filter((record) => record.provenance === "observed").length,
        candidateLessons: 0, verifiedLessons: 0, contradictedLessons: 0, publishedRevision: null,
      };
      this.db.prepare(`
        UPDATE learning_branches SET terminal=?, report=?, job_status='pending', queued_at=? WHERE run_id=? AND branch_id=?
      `).run(encoded, JSON.stringify(report), new Date().toISOString(), completion.runId, completion.branchId);
      return report;
    });
  }

  /** Worker can call after a browser run; recovery after restart sees queued jobs. */
  processNext(): LearningReport | null {
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT report FROM learning_branches WHERE job_status='pending' ORDER BY queued_at, rowid LIMIT 1
      `).get() as Row | undefined;
      return row ? this.process(LearningReportSchema.parse(JSON.parse(row.report as string))) : null;
    });
  }

  /** Targeted drain for a terminal branch, for callers that don't have a background worker. */
  finish(scope: LearningScope, terminal: LearningTerminal): LearningReport {
    const report = this.queue(scope, terminal);
    if (report.status === "completed") return report;
    return this.transaction(() => {
      const current = this.getReport(scope, terminal.runId, terminal.branchId);
      if (!current) throw new Error("Missing queued learning job");
      return current.status === "completed" ? current : this.process(current);
    });
  }

  private process(report: LearningReport): LearningReport {
    const { scope, terminal } = report;
    const records = this.getExperiences(scope, terminal.runId, terminal.branchId);
    const learned = extractLessons(records);
    const current = this.getSnapshot(scope);
    let published: number | null = null;
    if (learned.length) {
      const key = scopeKey(scope);
      const latest = this.db.prepare("SELECT COALESCE(MAX(revision), 0) AS most_recent FROM learning_revisions WHERE scope_key=?")
        .get(key) as Row;
      const snapshot: KnowledgeSnapshot = {
        schemaVersion: 1, scope, revision: (latest.most_recent as number) + 1,
        priorRevision: current.revision, createdAt: new Date().toISOString(), lessons: mergeLessons(current.lessons, learned),
      };
      this.db.prepare("INSERT INTO learning_revisions VALUES (?, ?, ?, ?, ?)").run(
        key, snapshot.revision, current.revision, JSON.stringify(snapshot), snapshot.createdAt,
      );
      this.setHead(key, snapshot.revision);
      published = snapshot.revision;
    }
    const done: LearningReport = {
      ...report, status: "completed", publishedRevision: published,
      candidateLessons: learned.filter((lesson) => lesson.status === "candidate").length,
      verifiedLessons: learned.filter((lesson) => lesson.status === "observed_verified").length,
      contradictedLessons: learned.filter((lesson) => lesson.status === "contradicted").length,
    };
    this.db.prepare(`
      UPDATE learning_branches SET report=?, job_status='completed' WHERE run_id=? AND branch_id=?
    `).run(JSON.stringify(done), terminal.runId, terminal.branchId);
    return done;
  }
}
