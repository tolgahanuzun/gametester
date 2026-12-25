import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelProvider } from "../policies/providers/provider.js";

export const MODEL_SLOT_COUNT = 3;

function isLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A privilege error does not prove the owner is gone.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** All local worker processes sharing one instance data directory share this admission gate. */
export async function withModelSlot<T>(
  dataDir: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const dir = path.join(dataDir, "intelligence");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, "model-slots.sqlite"));
  const token = crypto.randomUUID();
  let acquired = false;
  try {
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS model_slots(slot INTEGER PRIMARY KEY CHECK(slot BETWEEN 1 AND 3), token TEXT UNIQUE NOT NULL, pid INTEGER NOT NULL)");
    const admit = db.prepare(`
      INSERT INTO model_slots(slot,token,pid)
      SELECT slot, ?, ? FROM (SELECT 1 AS slot UNION ALL SELECT 2 UNION ALL SELECT 3)
      WHERE slot NOT IN (SELECT slot FROM model_slots) ORDER BY slot LIMIT 1`);
    const release = db.prepare("DELETE FROM model_slots WHERE token=?");
    const list = db.prepare("SELECT token,pid FROM model_slots");
    while (!acquired) {
      signal?.throwIfAborted();
      // Never expire a slot simply because an alive owner's event loop was
      // delayed. That could admit a fourth request while a retry is in flight.
      for (const row of list.all()) {
        if (!isLive(Number(row.pid))) release.run(String(row.token));
      }
      acquired = Number(admit.run(token, process.pid).changes) === 1;
      if (!acquired) await delay(45, undefined, { signal });
    }
    signal?.throwIfAborted();
    return await operation();
  } finally {
    try {
      if (acquired) db.prepare("DELETE FROM model_slots WHERE token=?").run(token);
    } finally {
      db.close();
    }
  }
}

export function governModel(provider: ModelProvider, dataDir: string): ModelProvider {
  return {
    name: provider.name,
    wantsImage: provider.wantsImage,
    fixtureProvider: provider.fixtureProvider,
    decide: (input, signal) => withModelSlot(dataDir, () => provider.decide(input, signal), signal),
    ...(provider.dispose ? { dispose: () => provider.dispose?.() } : {}),
  };
}
