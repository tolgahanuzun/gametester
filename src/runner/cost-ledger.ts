import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isTerminalState, type RunState } from "../contracts/run.js";

export interface CostBalance {
  known: number;
  reserved: number;
  unresolved: number;
  unknown: boolean;
  unreserved: boolean;
  attempts: number;
}

type Row = Record<string, unknown>;
const amount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Durable per-run balances include the parent's frozen balance at enqueue time. */
export class CostLedger {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cost_balances (
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
        known REAL NOT NULL, reserved REAL NOT NULL, unresolved REAL NOT NULL,
        unknown_cost INTEGER NOT NULL, unreserved INTEGER NOT NULL, attempts INTEGER NOT NULL,
        checksum TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS cost_attempts (
        attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES cost_balances(run_id),
        reservation REAL NOT NULL, state TEXT NOT NULL, actual REAL, checksum TEXT NOT NULL
      );
    `);
  }

  private checksum(runId: string, b: CostBalance): string {
    return crypto.createHash("sha256").update(JSON.stringify([
      runId, b.known, b.reserved, b.unresolved, b.unknown, b.unreserved, b.attempts,
    ])).digest("hex");
  }

  private attemptChecksum(runId: string, id: string, reservation: number, state = "reserved", actual: number | null = null): string {
    return crypto.createHash("sha256").update(JSON.stringify([runId, id, reservation, state, actual])).digest("hex");
  }

  private seal(runId: string): void {
    const b = this.decode(this.db.prepare("SELECT * FROM cost_balances WHERE run_id=?").get(runId) as Row | undefined);
    if (!b) throw new Error("Invalid cost balance");
    this.db.prepare("UPDATE cost_balances SET checksum=? WHERE run_id=?").run(this.checksum(runId, b), runId);
  }

  read(runId: string): CostBalance | null {
    const r = this.db.prepare("SELECT * FROM cost_balances WHERE run_id=?").get(runId) as Row | undefined;
    const b = this.decode(r);
    return b && r?.checksum === this.checksum(runId, b) ? b : null;
  }

  private decode(r: Row | undefined): CostBalance | null {
    if (!r || !amount(r.known) || !amount(r.reserved) || !amount(r.unresolved) ||
      (r.unknown_cost !== 0 && r.unknown_cost !== 1) || (r.unreserved !== 0 && r.unreserved !== 1) ||
      !Number.isSafeInteger(r.attempts) || (r.attempts as number) < 0) return null;
    return {
      known: r.known, reserved: r.reserved, unresolved: r.unresolved,
      unknown: r.unknown_cost === 1, unreserved: r.unreserved === 1, attempts: r.attempts as number,
    };
  }

  /** Called in the run creation transaction. Missing legacy balances stay missing. */
  initialize(runId: string, snapshotJson: string): void {
    let snapshot: { preset?: { maxCostUsd?: unknown }; resumeFromRunId?: unknown };
    try { snapshot = JSON.parse(snapshotJson) as typeof snapshot; } catch { return; }
    if (!snapshot || !amount(snapshot.preset?.maxCostUsd)) return;
    let balance: CostBalance = { known: 0, reserved: 0, unresolved: 0, unknown: false, unreserved: false, attempts: 0 };
    if (snapshot.resumeFromRunId !== undefined) {
      if (typeof snapshot.resumeFromRunId !== "string") return;
      const parent = this.db.prepare("SELECT state FROM runs WHERE run_id=?").get(snapshot.resumeFromRunId) as Row | undefined;
      if (!parent || !isTerminalState(parent.state as RunState)) return;
      const inherited = this.read(snapshot.resumeFromRunId);
      if (!inherited) return;
      // A terminal parent can no longer establish the outcome of an in-flight request.
      const pending = this.db.prepare("SELECT 1 FROM cost_attempts WHERE run_id=? AND state='reserved' LIMIT 1")
        .get(snapshot.resumeFromRunId);
      balance = inherited.reserved > 0 || pending ? {
        ...inherited, reserved: 0, unresolved: inherited.unresolved + inherited.reserved, unknown: true,
      } : inherited;
    }
    this.db.prepare("INSERT INTO cost_balances (run_id, known, reserved, unresolved, unknown_cost, unreserved, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      runId, balance.known, balance.reserved, balance.unresolved, Number(balance.unknown),
      Number(balance.unreserved), balance.attempts,
    );
    this.seal(runId);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
      throw err;
    }
  }

  reserve(runId: string, reservation: number, cap: number, fence: { owner: string; generation: number }): string | null {
    if (!amount(reservation) || !amount(cap)) return null;
    return this.transaction(() => {
      const lease = this.db.prepare("SELECT state, lease_owner, lease_generation FROM runs WHERE run_id=?")
        .get(runId) as Row | undefined;
      if (!lease || lease.state !== "running" || lease.lease_owner !== fence.owner ||
        lease.lease_generation !== fence.generation) return null;
      const b = this.read(runId);
      if (!b || b.unreserved || b.known + b.reserved + b.unresolved + reservation > cap + 1e-9) return null;
      const id = crypto.randomUUID();
      this.db.prepare("INSERT INTO cost_attempts VALUES (?, ?, ?, 'reserved', NULL, ?)")
        .run(id, runId, reservation, this.attemptChecksum(runId, id, reservation));
      this.db.prepare("UPDATE cost_balances SET reserved=reserved+?, attempts=attempts+1 WHERE run_id=?")
        .run(reservation, runId);
      this.seal(runId);
      return id;
    });
  }

  /** Repeated settlements leave the first result unchanged. */
  settle(runId: string, id: string, actual: number | null | undefined): boolean {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT reservation, state, actual, checksum FROM cost_attempts WHERE run_id=? AND attempt_id=?")
        .get(runId, id) as Row | undefined;
      if (!row || row.state !== "reserved" || !amount(row.reservation) ||
        row.actual !== null || row.checksum !== this.attemptChecksum(runId, id, row.reservation) || !this.read(runId)) return false;
      const reservation = row.reservation;
      const known = amount(actual);
      const state = known ? "known" : "unresolved";
      this.db.prepare("UPDATE cost_attempts SET state=?, actual=?, checksum=? WHERE attempt_id=?")
        .run(state, known ? actual : null, this.attemptChecksum(runId, id, reservation, state, known ? actual : null), id);
      this.db.prepare(`UPDATE cost_balances SET reserved=MAX(0, reserved-?), known=known+?, unresolved=unresolved+?,
        unknown_cost=MAX(unknown_cost, ?), unreserved=MAX(unreserved, ?) WHERE run_id=?`)
        .run(reservation, known ? actual : 0, known ? 0 : reservation, Number(!known),
          Number(known && actual > reservation + 1e-9), runId);
      this.seal(runId);
      return true;
    });
  }
}
