// Runs in a worker thread: reads a whole vault file through a connection of its own (see check.ts).
const { createRequire } = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const Engine = require('better-sqlite3-multiple-ciphers');

const { path, engineFile, key } = workerData;
const DAMAGE = /^SQLITE_(CORRUPT|NOTADB|IOERR_SHORT_READ)/;
const MOST = 20;

let db;
const problems = [];
const badText = [];
/** Damage is a finding. Anything else (a busy file, a disk that cannot be read) means the check did not run. */
const look = (fn) => {
  try { fn(); } catch (error) {
    if (!DAMAGE.test(String(error.code))) throw error;
    problems.push(error.message);
  }
};
let failure = null;
try {
  look(() => {
    db = new Engine(path, { readonly: true, fileMustExist: true, ...(engineFile && { nativeBinding: createRequire(engineFile)(engineFile) }) });
    if (key) {
      db.pragma("cipher='sqlcipher'");
      db.pragma(`key="x'${key}'"`);
    }
    db.pragma('busy_timeout=5000');
    for (const row of db.pragma(`integrity_check(${MOST})`)) if (row.integrity_check !== 'ok') problems.push(String(row.integrity_check).split('\n').slice(0, 3).join(' '));
  });
} catch (error) {
  failure = error.message;
}
try { db?.close(); } catch { /* nothing more to read */ }
parentPort.postMessage(failure === null ? { ok: !problems.length && !badText.length, problems: problems.slice(0, MOST), badText } : { failure });
