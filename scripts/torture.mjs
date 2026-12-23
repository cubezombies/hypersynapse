// Hurts throwaway vaults in every way we know, and checks after each time what is still there. See docs/stability.md.
//   npm run torture -- [--seed 1] [--kills 500] [--full 100] [--damage 500] [--cuts 200] [--part kills|full|damage|cuts]
//                      [--round N] [--jobs N] [--source] [--disk DIR]
// A failure prints the part and round; the same seed with --part and --round repeats it. (What a kill interrupts depends on
// the computer's speed, so a kill may take several tries.) --source runs the service from its source, not the built program.
// --disk names a small, empty disk of its own (a tmpfs of 16 MB, say) and does the full-disk part there, with backups, restores
// and repairs too; without it a limit in the database is used.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultProcess } from '../packages/client-ts/src/process.ts';
import { backupNames, newVault, KEY, PAGE, APP } from './torture-vault.mjs';
import { runHousekeeping } from '../packages/service/src/housekeeping/housekeeping.ts';
import { healthStatus, runCheck } from '../packages/service/src/health/health.ts';
import { restoreBackup, takeCheckedBackup } from '../packages/service/src/backup/backups.ts';
import { deleteMemory, reviseMemory, writeMemory } from '../packages/service/src/memory/memories.ts';
import { writeExperience } from '../packages/service/src/learning/experiences.ts';
import { setMatch } from '../packages/service/src/proof/act.ts';
import { markWrong } from '../packages/service/src/wrong/wrong.ts';
import { openOrRepair, repairOpen } from '../packages/service/src/repair/repair.ts';
import { damagedDir } from '../packages/service/src/repair/swap.ts';
import { Db } from '../packages/service/src/store/sqlite.ts';

const ROOT = resolve(import.meta.dirname, '..');
const EXE = join(ROOT, 'packages', 'service', 'dist', platform() === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service');
const PARTS = { kills: 500, full: 100, damage: 500, cuts: 200 };

const args = { seed: 1, jobs: Math.max(1, Math.floor(availableParallelism() / 2)), ...PARTS };
for (let i = 2; i < process.argv.length; i += 1) {
  const name = process.argv[i].replace(/^--/, '');
  if (name === 'source') args.source = true;
  else args[name] = /^\d+$/.test(process.argv[i + 1]) ? Number(process.argv[++i]) : process.argv[++i];
}
if (args.disk) Object.assign(args, { part: 'full', jobs: 1 }); // the rounds would take each other's room
const SERVICE = !args.source && existsSync(EXE) ? { command: EXE, args: [] }
  : { command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')] };

/** The same numbers for the same seed, part and round. */
function dice(part, round) {
  let state = createHash('sha256').update(`${args.seed}/${part}/${round}`).digest().readUInt32LE(0) || 1;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  const below = (n) => Math.floor(next() * n);
  return { below, chance: (p) => next() < p, pick: (list) => list[below(list.length)], bytes: (n) => Buffer.from(Array.from({ length: n }, () => below(256))) };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = async () => {};
const ctxOf = (v) => ({ db: v.db, readOnly: v.readOnly, appId: APP, formatVersion: v.formatVersion, now: () => new Date(), vault: v });
const put = (path, at, bytes) => { const b = readFileSync(path); bytes.copy(b, at); writeFileSync(path, b); };

/** Every memory in a vault that opens, by id. */
function contents(db) {
  const rows = db.prepare('SELECT id, title, body, damaged FROM memories').all();
  if (args.inject === 'lost') rows.pop(); // to see that a loss would be noticed
  return new Map(rows.map((m) => [m.id, m]));
}
/** What the user decided about memories that are still there: which task is not of a lesson's kind, and what is wrong. */
function decisionsKept(db, s, has, fail) {
  const out = db.prepare("SELECT 1 FROM task_matches WHERE lesson_id = ? AND task_id = ? AND belongs = 0 AND by = 'user'");
  const wrong = db.prepare('SELECT 1 FROM wrong_marks WHERE memory_id = ?');
  const lose = args.inject === 'decision'; // to see that a loss would be noticed
  for (const [lesson, task] of s.takenOut) if (has.has(lesson) && has.has(task) && (lose || !out.get(lesson, task))) fail(`the user took ${task} out of ${lesson}, and that is gone`);
  for (const id of s.wrong) if (has.has(id) && (lose || !wrong.get(id))) fail(`the user called ${id} wrong, and that is gone`);
}
const same = (a, b) => a.title === b.title && a.body === b.body;

/** The reader that repair is measured against, and shares nothing with it: ask for each row by number, and keep what is true. */
function readable(path, head, key, truth, work) {
  const copy = join(work, 'reader.db');
  const take = () => {
    copyFileSync(path, copy);
    // A file that was cut short can only be read again at its old length.
    if (statSync(copy).size < truth.size) truncateSync(copy, truth.size);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
  };
  take();
  const found = new Set();
  const read = () => {
    const db = new Db(copy, { key });
    try {
      const row = db.prepare('SELECT id, title, body FROM memories NOT INDEXED WHERE rowid = ?');
      for (let n = 1; n <= truth.last; n += 1) {
        try {
          const m = row.get(n);
          if (m && truth.live.has(m.id) && same(m, truth.live.get(m.id))) found.add(m.id);
        } catch { /* lost */ }
      }
    } finally { db.close(); }
  };
  try { read(); } catch { /* nothing without a first page */ }
  if (!found.size && head) {
    try {
      take();
      put(copy, 0, head);
      read();
    } catch { /* nothing with it either */ }
  }
  for (const s of ['', '-wal', '-shm']) rmSync(copy + s, { force: true });
  return found;
}

/** What must hold for a vault that was damaged and opened again. */
async function checkRepaired(ctx, s, before, fail) {
  const has = contents(ctx.db);
  const [repair] = healthStatus(ctx).repairs;
  const verdict = ctx.db.prepare('PRAGMA integrity_check').get().integrity_check;
  if (verdict !== 'ok') fail(`the vault is not sound: ${verdict}`);
  const fromBackup = new Set(repair?.fromBackup);
  for (const id of before.readable) {
    if (!has.has(id)) fail(`${id} could be read in the damaged file and is gone`);
    else if (!same(has.get(id), s.live.get(id))) fail(`${id} could be read in the damaged file and has another text`);
  }
  for (const id of s.inBackup) if (s.live.has(id) && !has.has(id)) fail(`${id} is in the backup and is gone`);
  for (const [id, m] of has) {
    if (s.deleted.has(id)) { if (!repair?.maybeDeleted.includes(id)) fail(`${id} was deleted, is back, and nobody is told`); continue; }
    const real = s.live.get(id);
    if (m.damaged) continue; // said to be damaged
    if (!real) fail(`${id} never was a memory`);
    else if (!same(m, real) && !fromBackup.has(id)) fail(`${id} has another text, and nobody is told`);
  }
  const gone = [...s.live.keys()].filter((id) => !has.has(id)).length;
  if (repair && gone > repair.lost && !repair.lostAtLeast) fail(`${gone} are gone, and the report says ${repair.lost}`);
  if (repair) {
    const kept = join(damagedDir(s.path), repair.damagedFile);
    if (!readFileSync(kept).equals(before.file)) fail('the damaged file was changed');
    if (before.log?.length && !readFileSync(`${kept}-wal`).equals(before.log)) fail('the damaged write log was changed');
  } else if (gone) fail(`${gone} are gone without a repair`);
  return repair ? 'repaired' : 'no repair needed';
}
const filesOf = (path) => ({ file: readFileSync(path), log: existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : null });
const pictureOf = (s, dir) => ({
  ...filesOf(s.path),
  readable: readable(s.path, existsSync(`${s.path}.head`) ? readFileSync(`${s.path}.head`) : null, s.key, s, dir)
});

/** Open a damaged vault as the service does: repaired on opening, by a call that meets the damage, or by the daily check. */
async function openHurt(s, before) {
  const o = { now: new Date(), notice: quiet, key: s.key };
  const v = await openOrRepair(s.path, APP, o);
  const ctx = ctxOf(v);
  let repaired = false;
  try { repaired = healthStatus(ctx).repairs.length > 0; } catch { /* met by the check */ }
  if (!repaired && (await runCheck(ctx, new Date())).problems.length) {
    if (before) Object.assign(before, filesOf(s.path)); // ordinary use has changed the file since
    await repairOpen(ctx, o);
  }
  return ctx;
}

const rounds = {
  async damage(d, dir, fail) {
    const s = await newVault(dir, { key: d.chance(0.5) ? KEY : undefined, log: d.chance(0.5) });
    const size = statSync(s.path).size;
    const harm = d.pick(['page', 'pages', 'start', 'start and pages', 'part', 'parts', 'run', 'empty']);
    const noise = (n) => (d.chance(0.5) ? Buffer.alloc(n) : d.bytes(n));
    const page = () => (1 + d.below(size / PAGE - 1)) * PAGE;
    if (harm === 'empty') { if (d.chance(0.5)) truncateSync(s.path, 0); else writeFileSync(s.path, Buffer.alloc(size)); }
    if (harm.startsWith('start')) put(s.path, 0, noise(PAGE));
    if (harm === 'page') put(s.path, page(), noise(PAGE));
    if (harm.endsWith('pages')) for (let n = 2 + d.below(20); n > 0; n -= 1) put(s.path, page(), noise(PAGE));
    if (harm.startsWith('part')) for (let n = harm === 'part' ? 1 : 2 + d.below(6); n > 0; n -= 1) put(s.path, PAGE + d.below(size - 2 * PAGE), noise(1 + d.below(900)));
    if (harm === 'run') { const n = PAGE + d.below(PAGE * 30); put(s.path, PAGE + d.below(size - PAGE - n), noise(n)); }
    const before = pictureOf(s, dir);
    const ctx = await openHurt(s, before);
    try { return `${harm}: ${await checkRepaired(ctx, s, before, fail)}`; } finally { ctx.vault.close(); }
  },

  /** What a power cut can leave: a log that ends anywhere, a vault half brought up to date, a file that is too short. */
  async cuts(d, dir, fail) {
    const s = await newVault(dir, { key: d.chance(0.5) ? KEY : undefined, log: true });
    const how = d.pick(['log', 'half written', 'file']);
    const log = readFileSync(`${s.path}-wal`);
    if (how === 'log') truncateSync(`${s.path}-wal`, d.below(log.length));
    if (how === 'file') truncateSync(s.path, PAGE + d.below(statSync(s.path).size - PAGE));
    if (how === 'half written') {
      for (let at = 32; at + 24 + PAGE <= log.length; at += 24 + PAGE) {
        if (d.chance(0.5)) put(s.path, (log.readUInt32BE(at) - 1) * PAGE, log.subarray(at + 24, at + 24 + (d.chance(0.2) ? 512 * d.below(8) : PAGE)));
      }
    }
    const before = pictureOf(s, dir);
    const ctx = await openHurt(s, before);
    try {
      if (how === 'file') return `${how}: ${await checkRepaired(ctx, s, before, fail)}`;
      const has = contents(ctx.db);
      for (const [id, m] of s.live) {
        const must = how === 'half written' || !s.inLog.has(id);
        if (must && !has.has(id)) fail(`${id} was stored and is gone`);
        if (has.has(id) && !same(has.get(id), m)) fail(`${id} has another text`);
      }
      if (healthStatus(ctx).repairs.length) fail('a vault that only needed its log was repaired');
      return how;
    } finally { ctx.vault.close(); }
  },

  /** Space runs out in the middle of something. Afterwards there is room again, and nothing confirmed may be missing. */
  async full(d, dir, fail) {
    const s = await newVault(dir, { key: d.chance(0.5) ? KEY : undefined });
    const step = d.pick(args.disk ? ['write', 'housekeeping', 'backup', 'restore', 'repair'] : ['write', 'housekeeping', 'health']);
    if (step === 'repair') put(s.path, 0, Buffer.alloc(PAGE));
    const before = step === 'repair' ? pictureOf(s, dir) : null;
    const ballast = join(dir, 'ballast');
    if (args.disk) {
      const { bavail, bsize } = statfsSync(dir);
      const leave = d.below(statSync(s.path).size * 4);
      if (bavail * bsize > leave) writeFileSync(ballast, Buffer.alloc(bavail * bsize - leave));
    }
    let restored = false;
    let ranOut = false;
    let ctx = null;
    try {
      ctx = ctxOf(await openOrRepair(s.path, APP, { key: s.key, now: new Date(), notice: quiet }));
      if (!args.disk) ctx.db.exec(`PRAGMA max_page_count=${ctx.db.prepare('PRAGMA page_count').get().page_count + d.below(12)}`);
      if (step === 'write') for (let i = 0; i < 300; i += 1) change(ctx, s, d, i);
      if (step === 'housekeeping') ranOut = (await runHousekeeping(ctx, new Date(Date.now() + 400 * 86_400_000), { force: true })).warnings.length > 0;
      if (step === 'health') await runCheck(ctx, new Date());
      if (step === 'backup') await takeCheckedBackup(ctx, new Date());
      if (step === 'restore') { restoreBackup(ctx, backupNames(s.path).at(-1), new Date()); restored = true; }
    } catch (error) {
      ranOut = true;
      if (!/full|space|ENOSPC|could not|cannot|disk/i.test(`${error.code} ${error.message}`)) fail(`${step} ended with: ${error.message}`);
    }
    try { ctx?.vault.close(); } catch { /* no room to tidy up in */ }
    rmSync(ballast, { force: true });
    ctx = await openHurt(s, before);
    try {
      if (before) return `${step}: ${await checkRepaired(ctx, s, before, fail)}`;
      const has = contents(ctx.db);
      if (healthStatus(ctx).repairs.length) fail('a full disk was taken for damage');
      const expected = restored ? s.inBackup : new Set(s.live.keys());
      if (step !== 'housekeeping') for (const id of expected) if (!has.has(id)) fail(`${id} was confirmed and is gone`);
      if (!restored) for (const id of s.deleted) if (has.has(id)) fail(`${id} was deleted and is back`);
      if (!restored) decisionsKept(ctx.db, s, has, fail);
      return `${step}${ranOut ? ', space ran out' : ''}`;
    } finally { ctx.vault.close(); }
  },

  /** The service is killed in the middle of something, sometimes again while it starts. */
  async kills(d, dir, fail) {
    const s = await newVault(dir, { key: d.chance(0.5) ? KEY : undefined });
    const step = d.pick(['write', 'write', 'housekeeping', 'backup', 'restore', 'repair']);
    let before = null;
    if (step === 'repair') {
      put(s.path, 0, Buffer.alloc(PAGE));
      for (let n = d.below(4); n > 0; n -= 1) put(s.path, (1 + d.below(statSync(s.path).size / PAGE - 1)) * PAGE, Buffer.alloc(PAGE));
      before = pictureOf(s, dir);
    }
    const start = () => new VaultProcess({ ...SERVICE, vaultPath: s.path, appId: APP, key: s.key, maxRestarts: 0 });
    const kill = (p) => { const pid = p.pid(); if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* it has ended */ } };
    const unsure = new Map(); // asked for and not confirmed: either is right
    let p = start();
    if (step === 'repair') {
      let left = 1 + d.below(3);
      while (left-- > 0) {
        p.start().catch(() => {});
        await wait(d.below(args.source ? 2500 : 900));
        kill(p);
        await p.close().catch(() => {});
        p = start();
      }
    } else {
      await p.start();
      const busy = [];
      const call = (method, params) => p.call(method, params);
      const writer = async (n) => {
        for (let i = 0; ; i += 1) {
          const id = d.pick([...s.live.keys()]);
          const kind = d.below(10);
          if (unsure.has(id)) continue;
          if (kind < 6) {
            const m = { title: `new ${n}.${i}`, body: `written by ${n} ${'x'.repeat(d.below(2000))}` };
            const { memory } = await call('memory.write', { kind: 'knowledge', ...m, origin: 'user', trust: 'trusted' });
            s.live.set(memory.id, m);
          } else if (kind < 8) {
            const old = s.live.get(id);
            const m = { title: old.title, body: `changed ${n}.${i}` };
            const wrong = d.chance(0.5);
            unsure.set(id, m);
            if (wrong) await call('wrong.mark', { id, body: m.body });
            else await call('memory.revise', { id, body: m.body, reason: 'torture', actor: 'user' });
            s.live.set(id, m);
            if (wrong) s.wrong.add(id);
            unsure.delete(id);
          } else if (kind < 9) {
            // Unsure until the decision is confirmed, so that no other writer deletes one of the two first.
            const keep = ({ memory: m }) => { const now = { title: m.title, body: m.body }; unsure.set(m.id, now); s.live.set(m.id, now); return m.id; };
            const lesson = keep(await call('memory.write', { kind: 'lesson', title: `lesson ${n}.${i}`, body: 'learned', origin: 'user', trust: 'trusted' }));
            const task = keep(await call('memory.writeExperience', { situation: `task ${n}.${i}`, approach: 'tried', outcome: 'failure' }));
            await call('lessons.setMatch', { lessonId: lesson, taskId: task, belongs: false });
            s.takenOut.push([lesson, task]);
            unsure.delete(lesson);
            unsure.delete(task);
          } else {
            unsure.set(id, null);
            await call('memory.delete', { id, confirmTitle: s.live.get(id).title });
            s.live.delete(id);
            s.deleted.add(id);
            unsure.delete(id);
          }
        }
      };
      if (step !== 'restore') for (let n = 0; n < 4; n += 1) busy.push(writer(n));
      if (step === 'housekeeping') busy.push(call('housekeeping.run', {}));
      if (step === 'backup') busy.push(call('backup.now', {}));
      if (step === 'restore') busy.push(call('backup.restore', { file: backupNames(s.path).at(-1) }).then(() => { s.restored = true; }));
      const ended = Promise.allSettled(busy);
      await wait(d.below(step === 'write' ? 600 : 400));
      kill(p);
      const odd = (await ended).find((r) => r.status === 'rejected' && !/exited|down|closed/.test(r.reason.message));
      if (odd) fail(`${step} ended with: ${odd.reason.message}`);
      await p.close().catch(() => {});
      p = start();
      if (d.chance(0.3)) { // and again while it starts
        p.start().catch(() => {});
        await wait(d.below(400));
        kill(p);
        await p.close().catch(() => {});
        p = start();
      }
    }
    await p.start();
    await p.close();

    const ctx = await openHurt(s, before);
    try {
      if (before) return `${step}: ${await checkRepaired(ctx, s, before, fail)}`;
      const has = contents(ctx.db);
      if (healthStatus(ctx).repairs.length) fail('a kill was taken for damage');
      if (step === 'restore') {
        const isBackup = has.size === s.inBackup.size && [...s.inBackup].every((id) => has.has(id));
        const isLive = has.size === s.live.size && [...s.live.keys()].every((id) => has.has(id));
        if (!(isBackup || (isLive && !s.restored))) fail(`after a restore the vault is neither the old one nor the backup (${has.size})`);
        return step;
      }
      for (const [id, m] of s.live) {
        const maybe = unsure.has(id) ? unsure.get(id) : undefined;
        if (!has.has(id)) { if (maybe !== null) fail(`${id} was confirmed and is gone`); }
        else if (!same(has.get(id), m) && !(maybe && same(has.get(id), maybe))) fail(`${id} does not have the confirmed text`);
      }
      for (const id of s.deleted) if (has.has(id)) fail(`${id} was deleted and is back`);
      decisionsKept(ctx.db, s, has, fail);
      return step;
    } finally { ctx.vault.close(); }
  }
};

/** One more write, change or removal through the service's own functions, noted once it is stored. */
function change(ctx, s, d, i) {
  const id = d.pick([...s.live.keys()]);
  const kind = d.below(10);
  if (kind < 7) {
    const m = { title: `more ${i}`, body: `text ${i} ${'y'.repeat(d.below(1500))}` };
    s.live.set(writeMemory(ctx, { kind: 'knowledge', ...m, origin: 'user', trust: 'trusted' }).memory.id, m);
  } else if (kind < 8) {
    const m = { title: s.live.get(id).title, body: `changed ${i}` };
    const wrong = d.chance(0.5);
    if (wrong) markWrong(ctx, { id, body: m.body });
    else reviseMemory(ctx, { id, body: m.body, reason: 'torture', actor: 'user' });
    s.live.set(id, m);
    if (wrong) s.wrong.add(id);
  } else if (kind < 9) {
    const keep = ({ memory: m }) => { s.live.set(m.id, { title: m.title, body: m.body }); return m.id; };
    const lesson = keep(writeMemory(ctx, { kind: 'lesson', title: `lesson ${i}`, body: 'learned', origin: 'user', trust: 'trusted' }));
    const task = keep(writeExperience(ctx, { situation: `task ${i}`, approach: 'tried', outcome: 'failure' }));
    setMatch(ctx, { lessonId: lesson, taskId: task, belongs: false });
    s.takenOut.push([lesson, task]);
  } else {
    deleteMemory(ctx, { id, confirmTitle: s.live.get(id).title });
    s.live.delete(id);
    s.deleted.add(id);
  }
}

/** A worker: does the rounds it is told and says how each went. */
async function work() {
  process.stderr.write = () => true; // the service's own log lines
  for await (const line of (await import('node:readline')).createInterface({ input: process.stdin })) {
    const { part, round } = JSON.parse(line);
    const failures = [];
    const dir = join(part === 'full' && args.disk ? resolve(args.disk) : join(ROOT, 'tmp'), `torture-${process.pid}-${part}-${round}`);
    mkdirSync(dir, { recursive: true });
    let what = '';
    const started = Date.now();
    try { what = await rounds[part](dice(part, round), dir, (why) => { if (failures.length < 5) failures.push(why); }); } catch (error) { failures.push(`${error.message} ${String(error.stack).split('\n')[1] ?? ''}`.trim()); }
    if (!failures.length || part === 'full' && args.disk) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    process.stdout.write(`${JSON.stringify({ part, round, what, ms: Date.now() - started, failures, dir: failures.length ? dir : undefined })}\n`);
  }
}

async function main() {
  const todo = [];
  for (const part of Object.keys(PARTS)) {
    if (args.part && args.part !== part) continue;
    if (args.round !== undefined) todo.push({ part, round: args.round });
    else for (let round = 0; round < args[part]; round += 1) todo.push({ part, round });
  }
  const total = todo.length;
  const results = [];
  const started = Date.now();
  const lost = [];
  await Promise.all(Array.from({ length: Math.min(args.jobs, total) }, () => new Promise((done) => {
    let current = null;
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), ...process.argv.slice(2), '--worker', '1'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, cwd: ROOT });
    const next = () => { current = todo.shift() ?? null; if (current) child.stdin.write(`${JSON.stringify(current)}\n`); else child.stdin.end(); };
    let text = '';
    child.stdout.setEncoding('utf8').on('data', (t) => {
      text += t;
      for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n')) {
        const r = JSON.parse(text.slice(0, nl));
        text = text.slice(nl + 1);
        results.push(r);
        if (r.failures.length) console.log(`FAILED ${r.part} round ${r.round} (${r.what || '-'}): ${r.failures.join('; ')}\n  repeat: npm run torture -- --seed ${args.seed} --part ${r.part} --round ${r.round}\n  files: ${r.dir}`);
        else if (results.length % 100 === 0) console.log(`${results.length} of ${total}`);
        next();
      }
    });
    child.on('exit', () => { if (current) lost.push(current); done(); });
    next();
  })));
  for (const l of lost) console.log(`FAILED ${l.part} round ${l.round}: the worker ended`);

  const table = {};
  for (const r of results) {
    const t = (table[r.part] ??= { rounds: 0, failures: 0, slowestMs: 0, what: {} });
    t.rounds += 1;
    t.failures += r.failures.length ? 1 : 0;
    t.slowestMs = Math.max(t.slowestMs, r.ms);
    if (r.what) t.what[r.what] = (t.what[r.what] ?? 0) + 1;
  }
  const failed = results.filter((r) => r.failures.length).length + lost.length;
  const summary = {
    version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version, seed: args.seed, program: SERVICE.args.length ? 'source' : 'built program',
    computer: `${platform()} ${release()}, ${cpus()[0]?.model.trim()}, ${Math.round(totalmem() / 2 ** 30)} GB`, smallDisk: Boolean(args.disk), seconds: Math.round((Date.now() - started) / 1000), failed, parts: table
  };
  mkdirSync(join(ROOT, 'tmp'), { recursive: true });
  writeFileSync(join(ROOT, 'tmp', `torture-${args.seed}${args.disk ? '-disk' : ''}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = failed || !total ? 1 : 0;
}

await (args.worker ? work() : main());
