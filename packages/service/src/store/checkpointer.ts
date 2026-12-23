import { getAsset, isSea } from 'node:sea';
import { Worker } from 'node:worker_threads';
import { engineFile } from './engine-file.js';
import type { Db, Key } from './sqlite.js';

/**
 * A WAL checkpoint copies pages into the vault file and fsyncs it, which can take 100 ms or more. Run on the
 * service thread, that stalls every call behind it. During a long write burst (a housekeeping sweep) the
 * service turns its own auto-checkpoint off and a worker thread with its own connection checkpoints in
 * PASSIVE mode instead, which never blocks the service's reads or writes.
 */
/** The packaged program carries the worker's bundled source inside itself; from source it is a file. */
function spawnWorker(data: { path: string; intervalMs: number; key?: Key }): Worker {
  const workerData = { ...data, engineFile: engineFile() };
  return isSea()
    ? new Worker(getAsset('checkpoint-worker', 'utf8'), { eval: true, workerData })
    : new Worker(new URL('./checkpoint-worker.cjs', import.meta.url), { workerData });
}

const DEFAULT_AUTOCHECKPOINT = 1000;

export interface Checkpointer {
  stop(): Promise<void>;
}

/** Start background checkpoints for the vault at `path`; `stop` restores auto-checkpoint and waits for the worker. */
export function startCheckpointer(db: Db, path: string, { key, intervalMs = 250 }: { key?: Key; intervalMs?: number } = {}): Checkpointer {
  db.exec('PRAGMA wal_autocheckpoint=0');
  let exited: Promise<void> | null = null;
  let worker: Worker | null = null;
  try {
    const w = spawnWorker({ path, intervalMs, key });
    // An error ends the worker; checkpoints then fall back to the restored auto-checkpoint.
    w.on('error', (error: Error) => process.stderr.write(`[hypersynapse] background checkpoints failed: ${error.message}\n`));
    exited = new Promise<void>((resolve) => w.once('exit', () => resolve()));
    worker = w;
  } catch {
    worker = null;
  }
  return {
    async stop() {
      if (worker && exited) {
        const w = worker;
        worker = null;
        w.postMessage('stop');
        await exited;
      }
      db.exec(`PRAGMA wal_autocheckpoint=${DEFAULT_AUTOCHECKPOINT}`);
    }
  };
}
