import { test, expect } from 'vitest';
import { FORMAT_VERSION } from '@hypersynapse/protocol';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, count, ctxOf, DAMAGE_KEY, fill, hurt, PAGE, put, seeded, type Hurt, type Seeded } from './damage.js';
import { createVault, type Vault } from '../../client-ts/src/index.js';
import { backupDir, takeBackup } from '../src/backup/backups.js';
import { healthStatus } from '../src/health/health.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { registerHandlers } from '../src/handlers.js';
import { getMemory } from '../src/memory/memories.js';
import { isDamage } from '../src/repair/damage.js';
import { clearDamaged, openOrRepair, repairOpen, type RepairOptions } from '../src/repair/repair.js';
import { damagedFiles } from '../src/repair/swap.js';
import { createDispatcher } from '../src/rpc/dispatch.js';
import { createCoreHandlers } from '../src/rpc/core.js';
import { openVault } from '../src/store/db.js';
import { Db } from '../src/store/sqlite.js';
import { MIGRATIONS } from '../src/store/migrations.js';

const NOW = new Date('2026-06-10T12:00:00.000Z');
const DAY = 86_400_000;
const N = 1500;
const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const KINDS: Hurt[] = ['head', 'cut', 'tablePage', 'indexPage', 'pages20'];

/** A closed vault with one backup and 30 later memories. */
function vault(key?: string, dir = freshDir('repair')): Seeded & { fresh: string[] } {
  const s = seeded(dir, N, { key });
  const v = openVault(s.path, APP, { key });
  takeBackup(ctxOf(v), new Date(NOW.getTime() - DAY));
  const fresh = fill(ctxOf(v), 30, N);
  v.close();
  return { ...s, fresh };
}

async function open(s: { path: string; key?: string }, over: Partial<RepairOptions> & { appId?: string } = {}) {
  const told: string[] = [];
  const v = await openOrRepair(s.path, over.appId ?? APP, { key: s.key, now: NOW, notice: async (x) => { told.push(x); }, ...over });
  return { v, ctx: ctxOf(v, () => over.now ?? NOW), told };
}

/** Every file with its contents, to show that nothing was touched. */
const picture = (dir: string) => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).sort()
  .filter((f) => statSync(join(dir, f)).isFile()).map((f) => [f, createHash('sha1').update(readFileSync(join(dir, f))).digest('hex')]));

const service = (s: { path: string; key?: string }): Promise<Vault> => createVault({
  command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')], vaultPath: s.path, appId: APP, key: s.key
});

for (const key of [undefined, DAMAGE_KEY]) {
  const how = key ? 'encrypted' : 'plain';

  test(`a damaged vault ends up whole, whatever the damage (${how})`, async () => {
    for (const kind of KINDS) {
      const s = vault(key);
      hurt[kind](s);
      const bytes = readFileSync(s.path);
      const { v, ctx, told } = await open(s);
      // Some damage shows only once it is read; the daily check finds that.
      if (!told.length) await repairOpen(ctx, { now: NOW, notice: async (x) => { told.push(x); } });
      expect([kind, told]).toEqual([kind, ['started', 'finished']]);
      expect([kind, count(ctx.db) >= N, ctx.db.prepare('PRAGMA integrity_check').get()]).toEqual([kind, true, { integrity_check: 'ok' }]);
      const [repair] = healthStatus(ctx).repairs;
      expect([kind, repair.damagedFile]).toEqual([kind, 'vault-20260610120000.db']);
      expect([kind, readFileSync(join(dirname(s.path), 'damaged', repair.damagedFile!)).equals(bytes)]).toEqual([kind, true]);
      expect(readdirSync(dirname(s.path)).sort()).toEqual(['backups', 'damaged', 'vault.db', 'vault.db-shm', 'vault.db-wal', 'vault.db.head', 'vault.db.lock']);
      ctx.vault!.close();
      void v;
    }
  }, 60_000);

  test(`a start emptied to zeros, or a file with nothing in it, is damage and not a new vault (${how})`, async () => {
    for (const how of [(p: string) => writeFileSync(p, Buffer.alloc(PAGE * 50)), (p: string) => truncateSync(p, 0)]) {
      const s = vault(key);
      how(s.path);
      const { v, told } = await open(s);
      expect(told).toEqual(['started', 'finished']);
      expect(count(v.db)).toBe(N);
      v.close();
    }
  });

  test(`damage met by a call is repaired, and the call answers (${how})`, async () => {
    const s = vault(key);
    hurt.tablePage(s);
    const v = await service(s);
    const all = await Promise.all(s.ids.map((id) => v.userApi.get({ id })));
    expect(all.map((m) => m.id)).toEqual(s.ids);
    expect((await v.userApi.healthStatus({})).repairs).toHaveLength(1);
    await v.userApi.write({ kind: 'knowledge', title: 'after', body: 'still works' });
    const { repaired } = await v.userApi.hello({ clientProtocol: '1.6.0' });
    expect(repaired).toMatchObject({ kept: N + 30, lost: 0 });
    expect(Object.keys(repaired!).sort()).toEqual(['at', 'kept', 'lost']);
    await v.close();
  }, 60_000);

  test(`a vault that does not open is repaired before the first answer (${how})`, async () => {
    const s = vault(key);
    hurt.head(s);
    const v = await service(s);
    expect(v.info.repaired).toMatchObject({ kept: N + 30, lost: 0 });
    await v.close();
  }, 60_000);
}

function running(s: { path: string; key?: string }, now = () => NOW) {
  const v = openVault(s.path, APP, { key: s.key });
  const ctx = ctxOf(v, now);
  const calls = { repairs: 0 };
  ctx.repair = () => {
    ctx.repairing ??= (async () => { calls.repairs += 1; await repairOpen(ctx, { now: ctx.now(), notice: async () => {} }); })().finally(() => { ctx.repairing = undefined; });
    return ctx.repairing;
  };
  const dispatch = createDispatcher({ ...createCoreHandlers({ requestShutdown() {} }), ...registerHandlers() }, ctx);
  const call = async (method: string, params: object = {}) => (await dispatch({ jsonrpc: '2.0', id: 1, method, params })) as any;
  return { ctx, call, calls };
}

test('damage found by the daily check is repaired, and the day goes on', async () => {
  const s = vault();
  hurt.indexPage(s);
  const { ctx, calls } = running(s);
  const r = await runHousekeeping(ctx, NOW);
  expect(calls.repairs).toBe(1);
  expect(r).toMatchObject({ warnings: [], backup: { file: expect.any(String) } });
  expect(healthStatus(ctx).lastCheck).toMatchObject({ ok: true });
  expect(count(ctx.db)).toBe(N + 30);
  ctx.vault!.close();
});

test('many calls that meet the damage at once start one repair', async () => {
  const s = vault();
  hurt.tablePage(s);
  const { ctx, call, calls } = running(s);
  const all = await Promise.all(s.ids.map((id) => call('memory.get', { id })));
  expect(all.every((r) => r.result)).toBe(true);
  expect(calls.repairs).toBe(1);
  ctx.vault!.close();
});

test('a wrong key is still a wrong key, and no file changes', async () => {
  const s = vault(DAMAGE_KEY);
  const before = picture(dirname(s.path));
  await expect(open({ path: s.path, key: 'e5'.repeat(32) })).rejects.toMatchObject({ code: 1012 });
  expect(picture(dirname(s.path))).toEqual(before);
});

test('no key on an encrypted vault with old plain backups changes nothing', async () => {
  const s = vault(DAMAGE_KEY);
  const plain = vault();
  mkdirSync(backupDir(s.path), { recursive: true });
  copyFileSync(plain.path, join(backupDir(s.path), 'vault-20260601000000.db'));
  for (const spoil of [() => {}, () => writeFileSync(`${s.path}.head`, readFileSync(`${plain.path}.head`))]) {
    spoil();
    const before = picture(dirname(s.path));
    await expect(open({ path: s.path })).rejects.toMatchObject({ code: 1011 });
    expect(picture(dirname(s.path))).toEqual(before);
  }
});

test('a missing file starts a new vault, as before', async () => {
  const s = vault();
  rmSync(s.path);
  const { v, told } = await open(s);
  expect([count(v.db), told]).toEqual([0, []]);
  v.close();
});

test('a damaged vault of another app is refused', async () => {
  const s = vault();
  hurt.head(s);
  const before = picture(dirname(s.path));
  await expect(open(s, { appId: 'other' })).rejects.toMatchObject({ code: 1004 });
  expect(picture(dirname(s.path))).toEqual(before);
});

test('nothing to save and no backup: the first error stands', async () => {
  const dir = freshDir('repair');
  const path = join(dir, 'vault.db');
  writeFileSync(path, Buffer.alloc(PAGE * 3));
  const before = picture(dir);
  await expect(open({ path })).rejects.toMatchObject({ code: 1011 });
  expect(picture(dir)).toEqual(before);
});

const setAside = (s: Seeded, days: number[], base = 'vault') => {
  mkdirSync(join(dirname(s.path), 'damaged'), { recursive: true });
  for (const d of days) writeFileSync(join(dirname(s.path), 'damaged', `${base}-${new Date(NOW.getTime() - d * DAY).toISOString().replace(/\D/g, '').slice(0, 14)}.db`), 'x');
};

test('the third damage in 7 days leaves the vault read-only, says so, and a backup is the way out', async () => {
  const s = vault();
  setAside(s, [1, 5]);
  hurt.tablePage(s);
  const { ctx, call } = running(s);
  await expect(ctx.repair!()).rejects.toMatchObject({ message: expect.stringContaining('disk may be failing') });
  expect((await call('health.status')).result.blocked).toBe('repeated_damage');
  expect((await call('memory.write', { kind: 'knowledge', title: 't', body: 'b', origin: 'user', trust: 'trusted' })).error).toMatchObject({ code: 1005, data: { reason: 'repeated_damage' } });
  expect((await call('memory.get', { id: s.ids[0] })).result.id).toBe(s.ids[0]);
  const [backup] = (await call('backup.list')).result.items;
  expect((await call('backup.restore', { file: backup.file })).result.restoredFrom).toBe(backup.file);
  expect((await call('health.status')).result.blocked).toBeNull();
  expect((await call('memory.write', { kind: 'knowledge', title: 't', body: 'b', origin: 'user', trust: 'trusted' })).result.memory.title).toBe('t');
  ctx.vault!.close();
});

test('the third damage in 7 days to a vault that will not open is an error, and moves nothing', async () => {
  const s = vault();
  setAside(s, [1, 5]);
  hurt.head(s);
  const before = picture(dirname(s.path));
  await expect(open(s)).rejects.toMatchObject({ code: 1010, data: { reason: 'repeated_damage' } });
  expect(picture(dirname(s.path))).toEqual(before);
  setAside(s, []);
  const { v } = await open(s, { now: new Date(NOW.getTime() + 5 * DAY) });
  expect(count(v.db)).toBe(N + 30);
  v.close();
});

test('too little space moves nothing and names the space', async () => {
  const s = vault();
  hurt.head(s);
  const before = picture(dirname(s.path));
  await expect(open(s, { freeBytes: () => 1000 })).rejects.toMatchObject({ message: expect.stringMatching(/needs \d{7,} bytes of free space/) });
  expect(picture(dirname(s.path))).toEqual(before);
});

test('a damaged vault of format 4 is repaired on the first start', async () => {
  for (const kind of ['head', 'tablePage'] as const) {
    const path = join(freshDir('repair'), 'vault.db');
    const raw = new Db(path);
    raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const m of MIGRATIONS.slice(0, 4)) m(raw);
    raw.exec("INSERT INTO meta VALUES('formatVersion','4'), ('appId','vy')");
    const ins = raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, created_at, updated_at, app_id)
      VALUES(?, 'knowledge', ?, ?, '[]', 'active', 'user', 'trusted', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'vy')`);
    raw.exec('BEGIN');
    for (let i = 0; i < 1000; i += 1) ins.run(`01${i}`, `t${i}`, 'b'.repeat(300));
    raw.exec('COMMIT');
    const page = (raw.prepare("SELECT pageno FROM dbstat WHERE name = 'memories' AND pagetype = 'leaf' LIMIT 1 OFFSET 20").get() as any).pageno;
    raw.close();
    put(path, kind === 'head' ? 0 : (page - 1) * PAGE, Buffer.alloc(PAGE));
    const { v } = await open({ path });
    expect([kind, v.formatVersion, count(v.db) >= 970]).toEqual([kind, FORMAT_VERSION, true]);
    expect(getMemory(ctxOf(v), { id: '01999' }).title).toBe('t999');
    expect(readdirSync(dirname(path)).filter((f) => f.includes('.bak-'))).toEqual([]);
    v.close();
  }
});

test('two vaults in one folder do not share backups or limits', async () => {
  const s = vault();
  const other = join(dirname(s.path), 'vault-two.db');
  copyFileSync(s.path, other);
  setAside(s, [1, 2, 3], 'vault-two');
  hurt.head(s);
  const { v } = await open(s);
  expect(count(v.db)).toBe(N + 30);
  v.close();
  hurt.head({ ...s, path: other });
  await expect(open({ path: other })).rejects.toMatchObject({ data: { reason: 'repeated_damage' } });
});

test('busy, full and read errors are not damage', () => {
  for (const code of ['SQLITE_BUSY', 'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_IOERR_READ', 'SQLITE_CONSTRAINT', undefined]) expect(isDamage({ code })).toBe(false);
  for (const code of ['SQLITE_CORRUPT', 'SQLITE_CORRUPT_VTAB', 'SQLITE_CORRUPT_INDEX', 'SQLITE_NOTADB']) expect(isDamage({ code })).toBe(true);
});

test('an error that is not damage never starts a repair', async () => {
  const s = vault();
  const { ctx, calls } = running(s);
  const dispatch = createDispatcher({ 'memory.get': () => { throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' }); } }, ctx);
  expect(await dispatch({ jsonrpc: '2.0', id: 1, method: 'memory.get', params: { id: 'x' } })).toMatchObject({ error: { code: -32603 } });
  expect(calls.repairs).toBe(0);
  ctx.vault!.close();
});

test('damaged files over 90 days old, and beyond three, are removed; dismissing can remove one now', async () => {
  const s = vault();
  setAside(s, [1, 91, 10, 20, 30]);
  clearDamaged(s.path, NOW);
  expect(damagedFiles(s.path).map((d) => Math.round((NOW.getTime() - d.at.getTime()) / DAY))).toEqual([1, 10, 20]);
  rmSync(join(dirname(s.path), 'damaged'), { recursive: true });
  hurt.head(s);
  const { v } = await open(s);
  v.close();
  const { ctx, call } = running(s);
  const { repairs, damagedFolder } = (await call('health.status')).result;
  expect(existsSync(join(damagedFolder, repairs[0].damagedFile))).toBe(true);
  await call('health.dismiss', { id: repairs[0].id, deleteFile: true });
  expect(readdirSync(damagedFolder)).toEqual([]);
  expect((await call('health.status')).result.repairs[0]).toMatchObject({ damagedFile: null, dismissed: true });
  expect((await call('hello', { clientProtocol: '1.6.0' })).result.repaired).toBeNull();
  ctx.vault!.close();
});

test('the model side never sees ids of a repair', async () => {
  const s = vault();
  const v = await service(s);
  expect(Object.keys(v.modelApi).filter((k) => /health|repair/i.test(k))).toEqual([]);
  expect(v.info.repaired).toBeNull();
  await v.close();
}, 30_000);
