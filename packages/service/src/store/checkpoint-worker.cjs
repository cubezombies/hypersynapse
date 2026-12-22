// Runs in a worker thread: checkpoints the vault through a connection of its own (see checkpointer.ts).
const { createRequire } = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const Engine = require('better-sqlite3-multiple-ciphers');

const { path, intervalMs, engineFile, key } = workerData;
const db = new Engine(path, engineFile ? { nativeBinding: createRequire(engineFile)(engineFile) } : {});
if (key) {
  db.pragma("cipher='sqlcipher'");
  db.pragma(`key="x'${key}'"`);
}
db.exec('PRAGMA busy_timeout=5000');
const checkpoint = () => { try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* the next one tries again */ } };
const timer = setInterval(checkpoint, intervalMs);
parentPort.on('message', () => { clearInterval(timer); checkpoint(); db.close(); parentPort.close(); });
