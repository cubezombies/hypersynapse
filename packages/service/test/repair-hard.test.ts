import { test, expect } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, copyOf, count, ctxOf, DAMAGE_KEY, fill, hurt, PAGE, put, seeded, type Seeded } from './damage.js';
import { takeBackup } from '../src/backup/backups.js';
import { checkFile } from '../src/health/check.js';
import { healthStatus } from '../src/health/health.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { housekeepingIdle } from '../src/housekeeping/flight.js';
import { registerHandlers } from '../src/handlers.js';
import { readHead } from '../src/repair/head.js';
import { openOrRepair, repairOpen } from '../src/repair/repair.js';
import { salvage, ROWID, type Salvage, type SalvagedRow, type SalvagedTable } from '../src/repair/salvage.js';
import { rebuild } from '../src/repair/rebuild.js';
import { damagedDir, dropFresh, freshPath, swapIn, workDir } from '../src/repair/swap.js';
import { createDispatcher } from '../src/rpc/dispatch.js';
import { openVault } from '../src/store/db.js';
import { Db } from '../src/store/sqlite.js';
import { encryptVault } from '../src/vault/encrypt.js';

// Damage that is harder than a page of noise: parts of pages, pages in a row, and trouble in the middle of a repair.

const NOW = new Date('2026-06-10T12:00:00.000Z');
const notice = async () => {};
const o = { now: NOW, notice };

/** `n` memories, all of them in the one backup. */
function vault(n = 300, key?: string): Seeded {
  const s = seeded(freshDir('hard'), n, { key });
  const v = openVault(s.path, APP, { key });
  takeBackup(ctxOf(v), new Date(NOW.getTime() - 86_400_000));
  v.close();
  return s;
}
const ids = (db: Db) => new Set((db.prepare('SELECT id FROM memories').all() as Array<{ id: string }>).map((r) => r.id));
const leaves = (s: Seeded) => {
  const db = new Db(s.path, { readOnly: true, key: s.key });
  try { return (db.prepare("SELECT pageno FROM dbstat WHERE name = 'memories' AND pagetype = 'leaf' ORDER BY path").all() as Array<{ pageno: number }>).map((r) => r.pageno); } finally { db.close(); }
};
async function repaired(s: Seeded, key = s.key) {
  const v = await openOrRepair(s.path, APP, { ...o, key });
  const ctx = ctxOf(v, () => NOW);
  let told = 0;
  try { told = healthStatus(ctx).repairs.length; } catch { /* that is damaged too */ }
  if (!told && (await checkFile(s.path, key)).problems.length) await repairOpen(ctx, o);
  return { ctx, repairs: healthStatus(ctx).repairs, close: () => ctx.vault!.close() };
}

for (const key of [undefined, DAMAGE_KEY]) {
  test(`random damage of any size never loses what the backup holds (${key ? 'encrypted' : 'plain'})`, async () => {
    const s = vault(300, key);
    let seed = Number(process.env.HARD_SEED ?? (key ? 7 : 3));
    const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const size = statSync(s.path).size;
    for (let run = 0; run < Number(process.env.HARD_RUNS ?? 25); run += 1) {
      const harm = Array.from({ length: 1 + random(4) }, () => {
        const length = 16 + random(6000);
        return { at: PAGE + random(size - PAGE - length), bytes: run % 3 ? Buffer.alloc(length) : Buffer.from(Array.from({ length }, () => random(256))) };
      });
      const done = harm.map((h) => `${h.at}+${h.bytes.length}`);
      const dir = freshDir('hard');
      const c = copyOf(s, dir);
      mkdirSync(join(dir, 'backups'));
      for (const f of readdirSync(join(dirname(s.path), 'backups'))) copyFileSync(join(dirname(s.path), 'backups', f), join(dir, 'backups', f));
      if (run % 2) copyFileSync(`${s.path}.head`, `${c.path}.head`);
      for (const h of harm) put(c.path, h.at, h.bytes);
      const started = Date.now();
      const r = await repaired(c);
      const there = ids(r.ctx.db);
      expect([run, done, s.ids.filter((id) => !there.has(id)), (r.ctx.db.prepare('SELECT id FROM memories WHERE damaged = 0').all() as Array<{ id: string }>).filter((m) => !s.ids.includes(m.id))]).toEqual([run, done, [], []]);
      expect([run, done, Date.now() - started < 15_000]).toEqual([run, done, true]);
      r.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 600_000);
}

test('a part of a page that reads as empty rows counts as damage', async () => {
  const s = vault();
  put(s.path, (leaves(s)[20] - 1) * PAGE + 2048, Buffer.alloc(2048));
  const r = await repaired(s);
  expect(ids(r.ctx.db).size).toBe(300);
  expect(r.repairs[0].fromBackupCount).toBeGreaterThan(0);
  r.close();
});

test('reading ends when a broken row stands before a lost page', () => {
  const s = vault();
  const at = leaves(s);
  const page = readFileSync(s.path).subarray((at[20] - 1) * PAGE, at[20] * PAGE);
  put(s.path, (at[20] - 1) * PAGE + page.readUInt16BE(8 + 2 * (page.readUInt16BE(3) - 1)), Buffer.alloc(16));
  put(s.path, (at[21] - 1) * PAGE, Buffer.alloc(PAGE));
  const found = salvage(s.path, workDir(s.path))!;
  let n = 0;
  for (const _ of found.tables.get('memories')!.rows()) if (++n > 1000) break;
  expect(n).toBeLessThanOrEqual(300);
  expect(n).toBeGreaterThan(280);
  expect(found.tables.get('memories')!.complete()).toBe(false);
  found.close();
});

test('a swap that can neither go on nor go back is completed by the next start', () => {
  for (const [stuck, log] of [[2, false], [2, true], [3, true]] as const) {
    const s = vault(20);
    copyFileSync(s.path, freshPath(s.path));
    let n = 0;
    const rename = (from: string, to: string) => {
      n += 1;
      if (n >= stuck) throw Object.assign(new Error('held'), { code: 'EBUSY' });
      renameSync(from, to);
    };
    if (log) writeFileSync(`${s.path}-wal`, '');
    expect(() => swapIn(s.path, freshPath(s.path), NOW, { rename, waitMs: 0 })).toThrow();
    dropFresh(s.path); // as whoever asked for the swap does
    expect([existsSync(s.path), existsSync(freshPath(s.path))]).toEqual([false, true]);
    const v = openVault(s.path, APP);
    expect(count(v.db)).toBe(20);
    v.close();
    expect(readdirSync(damagedDir(s.path)).length).toBeGreaterThan(0);
  }
});

test('a vault moved aside with nothing to take its place is put back', () => {
  const s = vault(20);
  mkdirSync(damagedDir(s.path), { recursive: true });
  renameSync(s.path, join(damagedDir(s.path), 'vault-20260610120000.db'));
  writeFileSync(`${s.path}.swap.json`, JSON.stringify({ damagedFile: 'vault-20260610120000.db' }));
  const v = openVault(s.path, APP);
  expect(count(v.db)).toBe(20);
  v.close();
});

for (const key of [undefined, DAMAGE_KEY]) {
  test(`a vault file with nothing in it and a full write log is damage (${key ? 'encrypted' : 'plain'})`, async () => {
    const s = vault(50, key);
    const v = openVault(s.path, APP, { key });
    const later = fill(ctxOf(v), 5, 50);
    const log = readFileSync(`${s.path}-wal`);
    v.close();
    truncateSync(s.path, 0);
    writeFileSync(`${s.path}-wal`, log);
    const r = await repaired(s);
    const there = ids(r.ctx.db);
    expect(s.ids.every((id) => there.has(id))).toBe(true);
    expect(later.every((id) => there.has(id))).toBe(true);
    expect(existsSync(join(damagedDir(s.path), `${r.repairs[0].damagedFile}-wal`))).toBe(true);
    r.close();
  });

  test(`the damaged file and its write log are kept as they were (${key ? 'encrypted' : 'plain'})`, async () => {
    for (const kind of ['tablePage', 'indexPage'] as const) {
      const s = vault(1500, key);
      const v = openVault(s.path, APP, { key });
      fill(ctxOf(v), 5, 1500);
      const log = readFileSync(`${s.path}-wal`);
      v.close();
      hurt[kind](s);
      writeFileSync(`${s.path}-wal`, log);
      const before = readFileSync(s.path);
      const r = await repaired(s);
      const kept = join(damagedDir(s.path), r.repairs[0].damagedFile!);
      expect([kind, readFileSync(kept).equals(before), readFileSync(`${kept}-wal`).equals(log)]).toEqual([kind, true, true]);
      r.close();
    }
  });
}

test('damage to the search index is repaired', async () => {
  const s = vault(50);
  const db = new Db(s.path, { readOnly: true });
  const { pageno } = db.prepare("SELECT pageno FROM dbstat WHERE name = 'memories_fts_config'").get() as { pageno: number };
  db.close();
  const page = readFileSync(s.path).subarray((pageno - 1) * PAGE, pageno * PAGE);
  put(s.path, (pageno - 1) * PAGE + page.lastIndexOf('version'), Buffer.from('v'.repeat(7)));
  const v = openVault(s.path, APP);
  const ctx = ctxOf(v, () => NOW);
  ctx.repair = () => repairOpen(ctx, o);
  const call = createDispatcher(registerHandlers(), ctx);
  const r: any = await call({ jsonrpc: '2.0', id: 1, method: 'recall', params: { query: 'memory number 7' } });
  expect(r.result.memories.length).toBeGreaterThan(0);
  expect(healthStatus(ctx).repairs).toMatchObject([{ kept: 50, lost: 0 }]);
  ctx.vault!.close();
});

test('of a loose row and the backup the later one is taken', () => {
  const s = vault(3);
  const dir = join(dirname(s.path), 'backups');
  const backup = join(dir, readdirSync(dir)[0]);
  const b = new Db(backup, { readOnly: true });
  const row = b.prepare('SELECT * FROM memories WHERE id = ?').get(s.ids[0]) as SalvagedRow;
  b.close();
  const old = { ...row, [ROWID]: 1, title: 'an old title', updated_at: '2020-01-01T00:00:00.000Z', content_hash: '' };
  const none = { columns: ['id', 'at', 'type', 'memory_id', 'data'], rows: () => [], complete: () => false, loose: () => [] };
  const memories = { columns: Object.keys(row), rows: () => [], complete: () => false, loose: () => [old] };
  const found: Salvage = { format: 5, appId: APP, looseAreLive: false, close() {},
    tables: new Map<string, SalvagedTable>([['events', none], ['memories', memories]]) };
  const target = join(dirname(s.path), 'new.db');
  const summary = rebuild({ salvage: found, backup, backupName: 'b', target, appId: APP, now: NOW, damagedFile: 'x' });
  const db = new Db(target, { readOnly: true });
  expect((db.prepare('SELECT title FROM memories WHERE id = ?').get(s.ids[0]) as any).title).toBe(row.title);
  db.close();
  expect(summary.fromBackup).toContain(s.ids[0]);
});

test('a memory with damaged tags is kept, and put right where the backup can', async () => {
  for (const from of ['backup', 'nowhere'] as const) {
    const s = vault(1500);
    if (from === 'nowhere') rmSync(join(dirname(s.path), 'backups'), { recursive: true });
    const db = new Db(s.path);
    db.prepare("UPDATE memories SET tags = '[\"x' WHERE id = ?").run(s.ids[3]);
    db.close();
    hurt.indexPage(s);
    const r = await repaired(s);
    const row = r.ctx.db.prepare('SELECT tags, damaged, title FROM memories WHERE id = ?').get(s.ids[3]);
    expect(row).toEqual({ tags: '[]', damaged: from === 'backup' ? 0 : 1, title: 'memory number 3' });
    r.close();
  }
});

test('an encrypted vault without its key is never replaced by an old plain backup', async () => {
  const spoil: Array<(p: string) => void> = [(p) => put(p, 0, Buffer.alloc(PAGE)), (p) => truncateSync(p, 0)];
  for (const how of spoil) {
    const s = vault(40);
    encryptVault(s.path, APP, DAMAGE_KEY);
    how(s.path);
    await expect(openOrRepair(s.path, APP, o)).rejects.toMatchObject({ code: 1011 });
    expect(existsSync(damagedDir(s.path))).toBe(false);
    expect(readHead(s.path)).not.toBeNull();
  }
});

test('an old key that still opens a backup does not replace a vault with another key', async () => {
  const s = vault(40, DAMAGE_KEY);
  const other = seeded(freshDir('hard'), 20, { key: 'e5'.repeat(32) });
  openVault(other.path, APP, { key: other.key }).close();
  copyFileSync(other.path, s.path);
  copyFileSync(`${other.path}.head`, `${s.path}.head`);
  await expect(openOrRepair(s.path, APP, { ...o, key: DAMAGE_KEY })).rejects.toMatchObject({ code: 1012 });
  expect(existsSync(damagedDir(s.path))).toBe(false);
});

test('housekeeping that comes due during a repair does not start a second one', async () => {
  const s = vault(1500);
  hurt.indexPage(s);
  const v = openVault(s.path, APP);
  const ctx = ctxOf(v, () => NOW);
  ctx.repair = () => (ctx.repairing ??= housekeepingIdle(ctx).then(() => repairOpen(ctx, o)).finally(() => { ctx.repairing = undefined; }));
  const first = ctx.repair();
  const runs = [0, 20, 40, 80, 120].map((ms) => new Promise((r) => setTimeout(r, ms)).then(() => runHousekeeping(ctx, NOW)));
  await Promise.all([first, ...runs]);
  expect(healthStatus(ctx).repairs).toHaveLength(1);
  expect(readdirSync(damagedDir(s.path)).filter((f) => f.endsWith('.db'))).toHaveLength(1);
  ctx.vault!.close();
});

test('an open vault that passes a full check is not repaired', async () => {
  const s = vault(20);
  const ctx = ctxOf(openVault(s.path, APP), () => NOW);
  await expect(repairOpen(ctx, o)).rejects.toMatchObject({ data: { reason: 'sound' } });
  expect(existsSync(damagedDir(s.path))).toBe(false);
  expect(count(ctx.db)).toBe(20);
  ctx.vault!.close();
});

test('encrypting removes every plain copy a repair left, whatever state it is in', () => {
  const s = vault(20);
  mkdirSync(damagedDir(s.path));
  const at = (f: string) => join(damagedDir(s.path), f);
  copyFileSync(s.path, at('vault-20260601000000.db'));
  writeFileSync(at('vault-20260601000000.db-wal'), 'memory text');
  writeFileSync(at('vault-20260602000000.db'), Buffer.concat([Buffer.alloc(PAGE), Buffer.from('memory text')]));
  writeFileSync(at('vault-20260603000000.db-wal'), 'memory text');
  const r = encryptVault(s.path, APP, DAMAGE_KEY, { removePlainBackups: true });
  expect(readdirSync(damagedDir(s.path))).toEqual([]);
  expect(r.removed.filter((p) => p.includes('damaged'))).toHaveLength(3);
});

test('encrypting first completes a swap that a crash cut short', () => {
  const s = vault(20);
  const v = openVault(s.path, APP);
  fill(ctxOf(v), 5, 20);
  v.close();
  const old = seeded(freshDir('hard'), 10);
  copyFileSync(old.path, freshPath(s.path));
  writeFileSync(`${s.path}.swap.json`, JSON.stringify({ damagedFile: 'vault-20260610120000.db' }));
  encryptVault(s.path, APP, DAMAGE_KEY);
  const again = openVault(s.path, APP, { key: DAMAGE_KEY });
  expect(count(again.db)).toBe(10);
  again.close();
});

test.each([undefined, DAMAGE_KEY])('a damaged table list does not make closing work the write log into the original (key %s)', async (key) => {
  const s = vault(50, key);
  const list = new Db(s.path, { readOnly: true, key });
  const pages = (list.prepare("SELECT pageno FROM dbstat WHERE name IN ('sqlite_schema', 'sqlite_master') AND pageno > 1").all() as Array<{ pageno: number }>).map((r) => r.pageno);
  list.close();
  expect(pages.length).toBeGreaterThan(0);
  const v = openVault(s.path, APP, { key });
  fill(ctxOf(v), 20, 50);
  const crashed = join(freshDir('hardlog'), 'vault.db');
  for (const suffix of ['', '-wal', '.head']) copyFileSync(s.path + suffix, crashed + suffix);
  v.close();
  for (const page of pages) put(crashed, (page - 1) * PAGE, Buffer.alloc(PAGE));
  const [file, log] = [readFileSync(crashed), readFileSync(`${crashed}-wal`)];
  const after = await repaired({ ...s, path: crashed });
  try {
    expect(count(after.ctx.db)).toBe(70);
    const kept = join(damagedDir(crashed), after.repairs[0].damagedFile!);
    expect(readFileSync(kept).equals(file)).toBe(true);
    expect(readFileSync(`${kept}-wal`).equals(log)).toBe(true);
  } finally { after.close(); }
});
