// Runs in a worker thread: reads a whole vault file through a connection of its own (see check.ts).
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
const Engine = require('better-sqlite3-multiple-ciphers');

const { path, engineFile, key } = workerData;
const DAMAGE = /^SQLITE_(CORRUPT|NOTADB|IOERR_SHORT_READ|TOOBIG)/;
/** The same as isDamage in repair/damage.ts. */
const isDamage = (e) => DAMAGE.test(String(e.code)) || (e.code === 'SQLITE_ERROR' && /^(invalid fts5 file format|vtable constructor failed)/.test(e.message));
const MOST = 20;

/** The same as memoryHash in memory/hash.ts, on text that comes from the database. */
const hashOf = (m) => createHash('sha256').update(JSON.stringify([m.kind, m.title, m.body, m.tags])).digest('hex');

let db;
const problems = [];
const badText = [];
/** Damage is a finding. Anything else (a busy file, a disk that cannot be read) means the check did not run. */
const look = (fn) => {
  try { fn(); } catch (error) {
    if (!isDamage(error)) throw error;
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
  // A backup made before format 5 has no fingerprints.
  // In a damaged file the engine may walk in circles; the repair looks at every text itself.
  if (db && !problems.length) look(() => {
    if (!db.pragma('table_info(memories)').some((c) => c.name === 'content_hash')) return;
    const rows = db.prepare("SELECT id, kind, title, body, tags, content_hash AS hash FROM memories WHERE content_hash != ''");
    for (const r of rows.iterate()) if (hashOf(r) !== r.hash) badText.push(r.id);
  });
} catch (error) {
  failure = error.message;
}
try { db?.close(); } catch { /* nothing more to read */ }
parentPort.postMessage(failure === null ? { ok: !problems.length && !badText.length, problems: problems.slice(0, MOST), badText } : { failure });
