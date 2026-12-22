import { Worker } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';

/**
 * A WAL checkpoint copies pages into the vault file and fsyncs it, which can take 100 ms or more. Run on the
 * service thread, that stalls every call behind it. During a long write burst (a housekeeping sweep) the
 * service turns its own auto-checkpoint off and a worker thread with its own connection checkpoints in
 * PASSIVE mode instead, which never blocks the service's reads or writes.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData.path);
db.exec('PRAGMA busy_timeout=5000');
const checkpoint = () => { try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {} };
const timer = setInterval(checkpoint, workerData.intervalMs);
parentPort.on('message', () => { clearInterval(timer); checkpoint(); db.close(); parentPort.close(); });
`;

const DEFAULT_AUTOCHECKPOINT = 1000;

export interface Checkpointer {
  stop(): Promise<void>;
}

/** Start background checkpoints for the vault at `path`; `stop` restores auto-checkpoint and waits for the worker. */
export function startCheckpointer(db: DatabaseSync, path: string, intervalMs = 250): Checkpointer {
  db.exec('PRAGMA wal_autocheckpoint=0');
  let exited: Promise<void> | null = null;
  let worker: Worker | null = null;
  try {
    const w = new Worker(WORKER_SOURCE, { eval: true, workerData: { path, intervalMs } });
    // An error ends the worker; checkpoints then fall back to the restored auto-checkpoint.
    w.on('error', () => {});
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
