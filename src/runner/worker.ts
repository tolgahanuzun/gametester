import crypto from "node:crypto";
import { isTerminalState } from "../contracts/run.js";
import { executeRun } from "./executor.js";
import { PlaytestService } from "./service.js";

export interface WorkerOptions {
  dataDir?: string;
  pollMs?: number;
  leaseTtlMs?: number;
  concurrency?: number;
  once?: boolean;
  headless?: boolean;
  workerId?: string;
  log?: (line: string) => void;
}

export interface WorkerHandle {
  workerId: string;
  stop(): Promise<void>;
  done: Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Durable independent worker loop. Claims queued runs from SQLite with a
 * profile-scoped lease + generation fence, executes them in a Chromium driver,
 * renews the lease while running, recovers expired leases (worker_lost) and
 * honors cancel requests via AbortController.
 */
export function startWorker(options: WorkerOptions = {}): WorkerHandle {
  const service = new PlaytestService({ dataDir: options.dataDir });
  const store = service.store;
  const workerId =
    options.workerId ?? `wrk_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const pollMs = Math.max(20, options.pollMs ?? 250);
  const leaseTtlMs = Math.max(500, options.leaseTtlMs ?? 5000);
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 1)));
  const log = options.log ?? (() => {});
  let stopping = false;
  let lastRecover = 0;

  store.registerWorker(workerId, process.pid);
  const heartbeat = setInterval(() => {
    try {
      store.heartbeatWorker(workerId);
    } catch {
      /* transient db error */
    }
  }, 1000);
  heartbeat.unref?.();

  const runClaimed = async (run: NonNullable<ReturnType<typeof store.claimNextRun>>) => {
    log(`claimed run ${run.runId} (${run.projectId}/${run.scenarioId}, profile=${run.profileId})`);
    try {
      const snapshot = store.getRunSnapshot(run.runId);
      if (!snapshot) {
        throw new Error(
          `Run snapshot missing for ${run.runId}; refusing to execute from the live project registry`,
        );
      }
      const result = await executeRun({
        runId: run.runId,
        store,
        dataDir: service.dataDir,
        snapshot,
        workerOwner: workerId,
        leaseGeneration: run.leaseGeneration,
        leaseTtlMs,
        headless: options.headless ?? true,
      });
      log(
        `finished run ${run.runId}: state=${result.run.state} verdict=${result.run.verdict} stop=${result.run.stopReason} findings=${result.findings.length}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`run ${run.runId} crashed: ${msg}`);
      try {
        const cur = store.requireRun(run.runId);
        if (!isTerminalState(cur.state)) {
          store.updateRun(
            run.runId,
            {
              state: "failed",
              verdict: "inconclusive",
              stopReason: "harness_error",
              finishedAt: new Date().toISOString(),
              errorMessage: msg,
            },
            { owner: workerId, generation: run.leaseGeneration },
          );
        }
      } catch {
        /* best effort */
      }
      try {
        service.ensureRunReport(run.runId);
      } catch {
        /* best effort */
      }
    } finally {
      try {
        store.releaseLease(run.runId, workerId, run.leaseGeneration);
      } catch {
        /* ignore */
      }
    }
  };

  const done = (async () => {
    const active = new Set<Promise<void>>();
    try {
      while (!stopping) {
        const now = Date.now();
        if (now - lastRecover >= Math.min(1000, Math.max(100, leaseTtlMs))) {
          try {
            const recovered = store.recoverExpiredLeases(now);
            for (const r of recovered) {
              log(`recovered expired lease: ${r.runId} -> interrupted/${r.verdict}`);
              try {
                service.ensureRunReport(r.runId);
              } catch {
                /* best effort report for recovered run */
              }
            }
          } catch (err) {
            log(`recover error: ${err instanceof Error ? err.message : String(err)}`);
          }
          lastRecover = now;
        }

        let claimedAny = false;
        while (!stopping && active.size < concurrency) {
          let run;
          try {
            run = store.claimNextRun(workerId, leaseTtlMs, Date.now());
          } catch (err) {
            log(`claim error: ${err instanceof Error ? err.message : String(err)}`);
            break;
          }
          if (!run) break;
          claimedAny = true;
          const task = runClaimed(run).finally(() => {
            active.delete(task);
          });
          active.add(task);
          if (options.once) break;
        }

        if (active.size === 0) {
          if (options.once) break;
          await sleep(pollMs);
          continue;
        }
        if (options.once && claimedAny) {
          await Promise.allSettled([...active]);
          break;
        }
        await Promise.race([...active, sleep(pollMs)]);
      }
      if (active.size > 0) {
        await Promise.allSettled([...active]);
      }
    } finally {
      clearInterval(heartbeat);
      try {
        store.removeWorker(workerId);
      } catch {
        /* ignore */
      }
      service.close();
    }
  })();

  return {
    workerId,
    done,
    stop: async () => {
      stopping = true;
      await done;
    },
  };
}
