import { test, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { freshDir } from './helpers.js';
import { APP, ctxOf, DAMAGE_KEY, fill, hurt, layoutOf, PAGE, put, seeded, type Seeded } from './damage.js';
import { backupDir, takeBackup } from '../src/backup/backups.js';
import { listEvents } from '../src/events/events.js';
import { writeExperience } from '../src/learning/experiences.js';
import { learnTogether } from '../src/learning/associations.js';
import { addLink, removeLink } from '../src/memory/links.js';
import { getMemory, removeMemory, reviseMemory, writeMemory } from '../src/memory/memories.js';
import { recall } from '../src/recall/recall.js';
import { rebuild } from '../src/repair/rebuild.js';
import { salvage } from '../src/repair/salvage.js';
import { setSettings } from '../src/settings/settings.js';
import { openVault } from '../src/store/db.js';
import { Db } from '../src/store/sqlite.js';
import type { Ctx } from '../src/rpc/dispatch.js';

const T0 = new Date('2026-06-01T12:00:00.000Z');
const T1 = new Date('2026-06-02T12:00:00.000Z');
const NOW = new Date('2026-06-03T12:00:00.000Z');
const N = 1500;

interface Case extends Seeded { backup: string }

/** A vault with a backup, then `later` changes, closed. */
function vault(key: string | undefined, before: (c: Ctx, ids: string[]) => void, later: (c: Ctx, ids: string[]) => void): Case {
  const s = seeded(freshDir('rebuild'), N, { key });
  const v = openVault(s.path, APP, { key });
  let clock = T0;
  const ctx = ctxOf(v, () => clock);
  before(ctx, s.ids);
  const { file } = takeBackup(ctx, T0);
  clock = T1;
  later(ctx, s.ids);
  v.close();
  return { ...s, layout: layoutOf(s.path, key), backup: file };
}

function build(c: Case, { backup = true } = {}) {
  const dir = dirname(c.path);
  const target = join(dir, 'repaired.db');
  const read = salvage(c.path, join(dir, 'work'), c.key);
  const summary = rebuild({ salvage: read, backup: backup ? join(backupDir(c.path), c.backup) : null, backupName: backup ? c.backup : null, target, appId: APP, key: c.key, now: NOW, damagedFile: 'vault-x.db' });
  read?.close();
  const v = openVault(target, APP, { key: c.key });
  return { summary, v, ctx: ctxOf(v, () => NOW), has: (id: string) => v.db.prepare('SELECT 1 FROM memories WHERE id = ?').get(id) !== undefined };
}

/** The ids on the page that `hurt.tablePage` will ruin. */
function onPage(c: Case): string[] {
  const ruined = { ...c, path: join(freshDir('rebuild'), 'vault.db') };
  copyFileSync(c.path, ruined.path);
  hurt.tablePage(ruined);
  const r = salvage(ruined.path, join(dirname(ruined.path), 'work'), c.key)!;
  const memories = r.tables.get('memories')!;
  const left = new Set([...memories.rows(), ...memories.loose()].map((m) => m.id));
  r.close();
  const db = new Db(c.path, { readOnly: true, key: c.key });
  const ids = (db.prepare('SELECT id FROM memories').all() as Array<{ id: string }>).map((m) => m.id);
  db.close();
  return ids.filter((id) => !left.has(id));
}
const nothing = () => {};
const ruinEvents = (c: Case) => {
  const db = new Db(c.path, { readOnly: true, key: c.key });
  const pages = (db.prepare("SELECT pageno FROM dbstat WHERE name = 'events' AND pagetype = 'leaf'").all() as any[]).map((p) => p.pageno);
  db.close();
  for (const p of pages) put(c.path, (p - 1) * PAGE, randomBytes(PAGE));
};

for (const key of [undefined, DAMAGE_KEY]) {
  const how = key ? 'encrypted' : 'plain';

  test(`newer versions win, lost ones come from the backup and are listed (${how})`, () => {
    let fresh: string[] = [];
    const c = vault(key, nothing, (ctx, ids) => {
      reviseMemory(ctx, { id: ids[5], body: 'changed after the backup', actor: 'user', reason: 'test' });
      fresh = fill(ctx, 20, N);
    });
    const lost = onPage(c);
    expect(lost.length).toBeGreaterThan(0);
    hurt.tablePage(c);
    const { summary, v, ctx, has } = build(c);
    expect(getMemory(ctx, { id: c.ids[5] }).body).toBe('changed after the backup');
    expect([...c.ids, ...fresh].every(has)).toBe(true);
    expect(summary).toMatchObject({ kept: N + 20, lost: 0, lostAtLeast: false, maybeDeleted: [], maybeDeletedCount: 0, backup: c.backup });
    expect([...summary.fromBackup].sort()).toEqual([...lost].sort());
    expect(summary.fromBackupCount).toBe(lost.length);
    expect(v.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'repaired'").get()).toEqual({ n: 1 });
    v.close();
  });

  test(`a memory deleted after the backup stays deleted, even next to a bad page (${how})`, () => {
    const c0 = vault(key, nothing, nothing);
    const near = onPage(c0);
    const c = vault(key, nothing, nothing);
    const v0 = openVault(c.path, APP, { key });
    for (const id of near.slice(1)) removeMemory(ctxOf(v0, () => T1), id);
    v0.close();
    put(c.path, (c0.layout.tablePage - 1) * PAGE, randomBytes(PAGE));
    const { summary, v, has } = build(c);
    expect(near.slice(1).filter(has)).toEqual([]);
    expect(has(near[0])).toBe(true);
    expect(summary.maybeDeleted).toEqual([]);
    v.close();
  });

  test(`with the event log gone too, possible deletions are listed (${how})`, () => {
    const c = vault(key, nothing, nothing);
    const lost = onPage(c);
    hurt.tablePage(c);
    ruinEvents(c);
    const { summary, v, has } = build(c);
    expect(lost.every(has)).toBe(true);
    expect(summary).toMatchObject({ kept: N, lostAtLeast: true });
    expect([...summary.maybeDeleted].sort()).toEqual([...lost].sort());
    v.close();
  });

  test(`what was removed since the backup stays removed, and the rest of the vault survives (${how})`, () => {
    let link = '', kept = '', episode = '';
    const c = vault(key, (ctx, ids) => {
      link = addLink(ctx, { from: ids[0], to: ids[1], type: 'related' }).link.id;
      setSettings(ctx, { values: { 'recall.limit': 7 } });
    }, (ctx, ids) => {
      removeLink(ctx, { id: link });
      setSettings(ctx, { values: {}, clear: ['recall.limit'] });
      kept = addLink(ctx, { from: ids[2], to: ids[3], type: 'about' }).link.id;
      learnTogether(ctx, [ids[10], ids[11]], true);
      episode = writeExperience(ctx, { situation: 'the build failed', approach: 'read the log', outcome: 'success' } as any).memory.id;
    });
    hurt.tablePage(c);
    const { v, ctx } = build(c);
    expect((v.db.prepare('SELECT id FROM links').all() as any[]).map((l) => l.id)).toEqual([kept]);
    expect(v.db.prepare("SELECT 1 FROM settings WHERE key = 'recall.limit'").get()).toBeUndefined();
    expect(v.db.prepare('SELECT count(*) AS n FROM associations').get()).toEqual({ n: 1 });
    expect(getMemory(ctx, { id: episode }).experience).toMatchObject({ situation: 'the build failed' });
    v.close();
  });

  test(`no backup: what is readable is kept, and the rest is counted (${how})`, () => {
    const c = vault(key, nothing, nothing);
    const lost = onPage(c);
    hurt.tablePage(c);
    const { summary, v } = build(c, { backup: false });
    expect(summary).toMatchObject({ kept: N - lost.length, lost: lost.length, lostAtLeast: false, fromBackup: [], backup: null });
    v.close();
  });

  test(`every other kind of damage ends in a sound vault with nearly everything (${how})`, () => {
    for (const kind of ['head', 'cut', 'indexPage', 'pages20', 'text'] as const) {
      let fresh: string[] = [];
      const c = vault(key, nothing, (ctx) => { fresh = fill(ctx, 30, N); });
      hurt[kind](c);
      const { v, ctx, has, summary } = build(c);
      expect([kind, c.ids.every(has)]).toEqual([kind, true]);
      if (kind !== 'cut') expect([kind, fresh.filter(has).length >= 20]).toEqual([kind, true]);
      expect(summary.kept).toBeGreaterThanOrEqual(N);
      expect(recall(ctx, { query: '777' }).memories.map((m) => m.id)).toContain(c.ids[777]);
      v.close();
    }
  });
}

test('search finds every kept memory by title', () => {
  const c = vault(undefined, nothing, nothing);
  hurt.pages20(c);
  const { v } = build(c);
  const find = v.db.prepare('SELECT m.id FROM memories_fts f JOIN memories m ON m.seq = f.rowid WHERE memories_fts MATCH ?');
  for (let i = 0; i < N; i += 7) expect((find.all(`title : "${i}"`) as any[]).map((r) => r.id)).toEqual([c.ids[i]]);
  v.close();
});

test('events keep the order they came in', () => {
  const c = vault(undefined, nothing, (ctx, ids) => {
    for (const id of ids.slice(0, 5)) reviseMemory(ctx, { id, body: 'x', actor: 'user', reason: 'test' });
  });
  hurt.tablePage(c);
  const { v } = build(c);
  const newest = listEvents(v, { limit: 6 } as any).items.map((e: any) => [e.type, e.memoryId]);
  expect(newest).toEqual([['repaired', null], ...c.ids.slice(0, 5).reverse().map((id) => ['revised', id])]);
  v.close();
});

test('nothing readable: the backup is used, and the summary says so', () => {
  const c = vault(undefined, nothing, nothing);
  const summary = rebuild({ salvage: null, backup: join(backupDir(c.path), c.backup), backupName: c.backup, target: join(dirname(c.path), 'r.db'), appId: APP, now: NOW, damagedFile: 'd.db' });
  expect(summary).toMatchObject({ kept: N, lost: 0, lostAtLeast: true, fromBackupCount: N, maybeDeletedCount: N });
  expect(summary.fromBackup).toHaveLength(500);
});

test('damaged text without an exact copy is kept and marked, never swapped for older text', () => {
  let id = '';
  const c = vault(undefined, nothing, (ctx) => {
    id = writeMemory(ctx, { kind: 'knowledge', title: 'later', body: 'written later', origin: 'user', trust: 'trusted' }).memory.id;
  });
  const db = new Db(c.path);
  db.prepare("UPDATE memories SET body = 'wrxtten later' WHERE id = ?").run(id);
  db.prepare("UPDATE memories SET body = 'gone' WHERE id = ?").run(c.ids[3]);
  db.close();
  const { v, ctx } = build(c);
  expect(getMemory(ctx, { id })).toMatchObject({ body: 'wrxtten later', damaged: true });
  expect(getMemory(ctx, { id: c.ids[3] }).body).toMatch(/^body 3 /);
  v.close();
});

test('a target that cannot be made is thrown away', () => {
  const c = vault(undefined, nothing, nothing);
  const target = join(dirname(c.path), 'r.db');
  const bad = join(dirname(c.path), 'bad.db');
  copyFileSync(c.path, bad);
  hurt.indexPage({ ...c, path: bad });
  expect(() => rebuild({ salvage: null, backup: bad, backupName: 'bad.db', target, appId: APP, now: NOW, damagedFile: 'd.db' })).toThrow();
  expect(existsSync(target)).toBe(false);
});

test('a repair keeps what answers were given, what was matched and what is held back', () => {
  const rows = (db: Db) => ['answers', 'task_lessons', 'task_matches', 'wrong_marks', 'held'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
  let expected: unknown;
  const c = vault(undefined, nothing, (ctx, ids) => {
    const [lesson, other] = ['One', 'Two'].map((title) => writeMemory(ctx, { kind: 'lesson', title, body: 'b', origin: 'model', trust: 'untrusted' }).memory.id);
    const { recallId } = recall(ctx, { query: 'One' });
    const { memory } = writeExperience(ctx, { situation: 'A task', approach: '', outcome: 'failure', recallIds: [recallId!] });
    const at = T1.toISOString();
    ctx.db.prepare("INSERT INTO task_matches VALUES(?, ?, 0, 'user', ?)").run(other, memory.id, at);
    ctx.db.prepare("INSERT INTO wrong_marks VALUES(?, ?, '{}')").run(ids[0], at);
    ctx.db.prepare("INSERT INTO held VALUES(?, ?, ?, 'held')").run(lesson, ids[0], at);
    expected = rows(ctx.db);
  });
  hurt.tablePage(c);
  const { v } = build(c);
  expect(rows(v.db)).toEqual(expected);
  expect((expected as unknown[][]).every((r) => r.length > 0)).toBe(true);
  expect(v.db.prepare('SELECT count(*) AS n FROM experiences WHERE recalls_known = 1').get()).toEqual({ n: 1 });
  v.close();
});
