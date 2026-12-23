import { test, expect } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, copyOf, ctxOf, DAMAGE_KEY, fill, hurt, seeded, type Hurt } from './damage.js';
import { checkFile } from '../src/health/check.js';
import { openVault } from '../src/store/db.js';
import { backupDir, backupHandlers, newestGoodBackup, rotateBackups, takeBackup, takeCheckedBackup } from '../src/backup/backups.js';
import { recall } from '../src/recall/recall.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const DAY = 86_400_000;
const PAGES: Hurt[] = ['head', 'cut', 'tablePage', 'indexPage', 'pages20'];

for (const key of [undefined, DAMAGE_KEY]) {
  test(`a healthy file passes, and each kind of page damage fails (${key ? 'encrypted' : 'plain'})`, async () => {
    const good = seeded(freshDir('check'), 2000, { key });
    expect(await checkFile(good.path, key)).toEqual({ ok: true, problems: [], badText: [] });
    for (const kind of PAGES) {
      const s = copyOf(good, freshDir('check'));
      hurt[kind](s);
      const r = await checkFile(s.path, key);
      expect([kind, r.ok, r.problems.length > 0]).toEqual([kind, false, true]);
      expect(r.problems.length).toBeLessThanOrEqual(20);
    }
  });
}

test('a check that cannot run is an error, not a finding', async () => {
  await expect(checkFile(join(freshDir('check'), 'missing.db'))).rejects.toThrow('the check could not run');
});

function open(n = 2000) {
  const s = seeded(freshDir('check'), n);
  const v = openVault(s.path, APP);
  return { s, v, ctx: ctxOf(v, () => NOW), dir: backupDir(s.path) };
}

test('a backup that fails its check is removed and reported', async () => {
  const { s, v, ctx, dir } = open();
  await expect(takeCheckedBackup(ctx, NOW, (path) => hurt.tablePage({ ...s, path }))).rejects.toThrow('failed its check');
  expect(readdirSync(dir)).toEqual([]);
  v.close();
});

test('the newest good backup is found past damaged ones and those of other apps', async () => {
  const { s, v, ctx, dir } = open();
  const [oldest, middle, newest] = [3, 2, 1].map((d) => takeBackup(ctx, new Date(NOW.getTime() - d * DAY)).file);
  hurt.pages20({ ...s, path: join(dir, newest) });
  expect(await newestGoodBackup(s.path, APP)).toBe(middle);
  hurt.head({ ...s, path: join(dir, middle) });
  expect(await newestGoodBackup(s.path, APP)).toBe(oldest);
  expect(await newestGoodBackup(s.path, 'other')).toBeNull();
  v.close();
});

test('rotation keeps the newest good backup beyond the limits', () => {
  const { s, v, ctx, dir } = open(5);
  const [good, other] = [3, 2].map((d) => takeBackup(ctx, new Date(NOW.getTime() - d * DAY)).file);
  rotateBackups(s.path, 0, 0, NOW, good);
  expect(existsSync(join(dir, good))).toBe(true);
  expect(existsSync(join(dir, other))).toBe(false);
  v.close();
});

test('backup.list says which backups were checked', async () => {
  const { v, ctx } = open(5);
  const old = takeBackup(ctx, new Date(NOW.getTime() - DAY)).file;
  const h = backupHandlers();
  const made = (await h['backup.now']!({}, ctx)) as { file: string };
  expect((h['backup.list']!({}, ctx) as { items: Array<{ file: string; checked: boolean | null }> }).items.map((b) => [b.file, b.checked]))
    .toEqual([[made.file, true], [old, null]]);
  v.close();
});

test('50,000 memories are checked while recall answers within 100 ms', async () => {
  const { s, v, ctx } = open(5);
  fill(ctx, 50_000, 5);
  let done = false;
  const check = checkFile(s.path).finally(() => { done = true; });
  let slowest = 0;
  let calls = 0;
  while (!done) {
    const t = performance.now();
    recall(ctx, { query: '1234', tokenBudget: 1000 });
    slowest = Math.max(slowest, performance.now() - t);
    calls += 1;
    await new Promise((r) => setTimeout(r, 5));
  }
  expect((await check).ok).toBe(true);
  expect(calls).toBeGreaterThan(3);
  expect(slowest).toBeLessThan(100);
  v.close();
}, 120_000);
