import { LearningStore } from "../intelligence/learning/index.js";
import crypto from "node:crypto";
import { isTerminalState, type Run } from "../contracts/run.js";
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
  /** Grace period after the first stop signal before active runs are cancelled. */
  shutdownGraceMs?: number;
  /** Additional bounded wait after cancellation escalation for evidence finalization. */
  escalationGraceMs?: number;
}

export interface WorkerStopOptions {
  /** Second signal / operator escalation: cancel active runs immediately. */
  immediate?: boolean;
}

export interface WorkerHandle {
  workerId: string;
  stop(options?: WorkerStopOptions): Promise<void>;
  cancelActive(): void;
  done: Promise<void>;
}

interface ActiveRun {
  runId: string;
  controller: AbortController;
  promise: Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Durable independent worker loop. Claims queued runs from SQLite with a
 * profile-scoped lease + generation fence, executes them in a Chromium driver,
 * renews the lease while running, recovers expired leases (worker_lost) and
 * honors cancel requests via AbortController.
 *
 * Shutdown semantics:
 * - first signal stops claiming new work and drains active runs for up to
 *   `shutdownGraceMs` (default 10s);
 * - if the grace period expires, or on a second signal / `cancelActive()`,
 *   active runs owned by this worker are cancelled via their own
 *   AbortController and cancel_requested flag (never by killing unrelated
 *   processes). Each cancelled run still finalizes status/findings/evidence;
 * - the worker waits up to `escalationGraceMs` (default 15s) more before
 *   returning control, keeping total shutdown bounded.
 */
export function startWorker(options: WorkerOptions = {}): WorkerHandle {
  const service = new PlaytestService({ dataDir: options.dataDir });
  let learning: LearningStore | undefined;
  let lastLearningPoll = 0;
  const store = service.store;
  const workerId =
    options.workerId ?? `wrk_${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  const pollMs = Math.max(20, options.pollMs ?? 250);
  const leaseTtlMs = Math.max(500, options.leaseTtlMs ?? 5000);
  const shutdownGraceMs = Math.max(100, options.shutdownGraceMs ?? 10_000);
  const escalationGraceMs = Math.max(100, options.escalationGraceMs ?? 15_000);
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 1)));
  const log = options.log ?? (() => {});
  let stopping = false;
  let lastRecover = 0;
  let doneSettled = false;
  const active = new Set<ActiveRun>();

  store.registerWorker(workerId, process.pid);
  const heartbeat = setInterval(() => {
    try {
      store.heartbeatWorker(workerId);
    } catch {
      /* transient db error */
    }
  }, 1000);
  heartbeat.unref?.();

  const cancelActive = (): void => {
    for (const entry of active) {
      try {
        store.requestCancel(entry.runId);
      } catch {
        /* best effort persisted cancel request */
      }
      entry.controller.abort();
    }
  };

  const runClaimed = async (run: Run, controller: AbortController) => {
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
        signal: controller.signal,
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
              goalVerification: "not_verified",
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

        if (!stopping && (Date.now()-lastLearningPoll >= 500 || options.once)) {
          lastLearningPoll = Date.now();
          try {
            // Main DB records pending at enqueue. A crash between publishing
            // terminal status and queuing the job in the private learning DB
            // therefore leaves an idempotent repair for the next worker.
            const orphan=store.nextUnqueuedLearning();
            if (orphan && isTerminalState(orphan.state)) {
              const snapshot=store.getRunSnapshot(orphan.runId);
              if (snapshot?.intelligence?.learn) {
                const engine=snapshot.intelligence;
                learning??=new LearningStore(service.dataDir);
                learning.queue(engine.scope,{runId:orphan.runId,branchId:orphan.runId,state:orphan.state as "completed"|"blocked"|"failed"|"cancelled"|"interrupted",
                  goalVerification:orphan.goalVerification??null,inputRevision:engine.knowledge.revision,
                  sourceMode:snapshot.scenario.observationMode==="visual-only"&&!engine.allowSourceMap?"visual-only":"source-assisted"});
              }
              store.markLearningQueued(orphan.runId);
            }
            learning ??= new LearningStore(service.dataDir);
            learning.processNext();
          } catch (err) {
            log(`learning job: ${err instanceof Error ? err.message : String(err)}`);
          }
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
          const controller = new AbortController();
          const entry: ActiveRun = {
            runId: run.runId,
            controller,
            promise: Promise.resolve(),
          };
          entry.promise = runClaimed(run, controller).finally(() => {
            active.delete(entry);
          });
          active.add(entry);
          if (options.once) break;
        }

        if (active.size === 0) {
          if (options.once) break;
          if (stopping) break;
          await sleep(pollMs);
          continue;
        }
        if (options.once && claimedAny) {
          await Promise.allSettled([...active].map((e) => e.promise));
          break;
        }
        await Promise.race([...[...active].map((e) => e.promise), sleep(pollMs)]);
      }
      if (active.size > 0) {
        // Wait for active runs to finalize their own bounded cleanup. If a run
        // ignores cancellation past the escalation window we stop waiting so
        // shutdown stays bounded and report the straggler.
        const settled = await Promise.race([
          Promise.allSettled([...active].map((e) => e.promise)).then(() => true),
          sleep(escalationGraceMs).then(() => false),
        ]);
        if (!settled) {
          log(`shutdown deadline reached with ${active.size} run(s) still finalizing`);
          cancelActive();
        }
      }
    } finally {
      clearInterval(heartbeat);
      try {
        store.removeWorker(workerId);
      } catch {
        /* ignore */
      }
      learning?.close();
      service.close();
    }
  })();
  void done.then(() => {
    doneSettled = true;
  }).catch(() => {
    doneSettled = true;
  });

  const stop = async (stopOptions: WorkerStopOptions = {}): Promise<void> => {
    stopping = true;
    const grace = stopOptions.immediate ? 0 : shutdownGraceMs;
    if (stopOptions.immediate) cancelActive();
    const escalation = setTimeout(() => {
      cancelActive();
    }, grace);
    escalation.unref?.();
    const hardDeadline = Date.now() + grace + escalationGraceMs + 1500;
    try {
      while (!doneSettled && Date.now() < hardDeadline) {
        await Promise.race([done, sleep(Math.min(50, Math.max(1, hardDeadline - Date.now())))]);
      }
    } finally {
      clearTimeout(escalation);
    }
    if (!doneSettled) {
      log("worker stop returned after bounded deadline; active cleanup continues in-process");
    }
  };

  return {
    workerId,
    done,
    cancelActive,
    stop,
  };
}
