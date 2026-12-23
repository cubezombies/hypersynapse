import { test, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { freshDir, TEST_KEY } from './helpers.js';
import { vaultCtx } from './memHarness.js';
import { APP, ctxOf, hurt, seeded } from './damage.js';
import { memoryHash } from '../src/memory/hash.js';
import { archiveMemory, getMemory, reviseMemory, writeMemory } from '../src/memory/memories.js';
import { exportVault, importVault } from '../src/vault/transfer.js';
import { recall } from '../src/recall/recall.js';
import { listRules } from '../src/rules/rules.js';
import { provenLessons } from '../src/learning/state.js';
import { USABLE_SQL } from '../src/reflection/pool.js';
import { checkFile } from '../src/health/check.js';
import { openVault, type OpenVault } from '../src/store/db.js';
import { Db } from '../src/store/sqlite.js';
import { MIGRATIONS } from '../src/store/migrations.js';
import type { Ctx } from '../src/rpc/dispatch.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const row = (id: string, c = ctx) => c.db.prepare('SELECT kind, title, body, tags, content_hash AS hash, damaged FROM memories WHERE id = ?').get(id) as any;
const right = (id: string, c = ctx) => { const r = row(id, c); return r.hash === memoryHash(r); };
const w = (over: object = {}) => writeMemory(ctx, { kind: 'knowledge', title: 'alpha', body: 'the heron stands', tags: ['a "b"'], origin: 'user', trust: 'trusted', ...over } as any).memory.id;
const scramble = (id: string) => ctx.db.prepare("UPDATE memories SET body = 'the hexon stands' WHERE id = ?").run(id);
const mark = (id: string) => ctx.db.prepare('UPDATE memories SET damaged = 1 WHERE id = ?').run(id);

test('a format 4 vault gets a fingerprint for every memory', () => {
  const path = join(freshDir('hash'), 'vault.db');
  const raw = new Db(path);
  raw.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const m of MIGRATIONS.slice(0, 4)) m(raw);
  raw.exec("INSERT INTO meta VALUES('formatVersion','4'), ('appId','vy')");
  const ins = raw.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, created_at, updated_at, app_id)
    VALUES(?, 'knowledge', ?, 'b', '[]', 'active', 'user', 'trusted', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'vy')`);
  raw.exec('BEGIN');
  for (let i = 0; i < 2500; i += 1) ins.run(`01${i}`, `t${i}`);
  raw.exec('COMMIT');
  raw.close();
  const v = openVault(path, 'vy');
  const rows = v.db.prepare('SELECT kind, title, body, tags, content_hash AS hash FROM memories').all() as any[];
  expect(rows).toHaveLength(2500);
  expect(rows.every((r) => r.hash === memoryHash(r))).toBe(true);
  v.close();
});

test('writing, revising and importing keep the fingerprint right', () => {
  const id = w();
  expect(right(id)).toBe(true);
  const first = row(id).hash;
  reviseMemory(ctx, { id, body: 'the heron flies', actor: 'model', reason: 'test' });
  expect(right(id)).toBe(true);
  expect(row(id).hash).not.toBe(first);
  const other = vaultCtx();
  const path = join(freshDir('hashexp'), 'export.json');
  exportVault(ctx, { path });
  importVault(other.ctx, { path });
  expect(right(id, other.ctx)).toBe(true);
  other.vault.close();
});

test('changing status, trust, priority or use counts leaves it alone', () => {
  const id = w();
  const { hash } = row(id);
  reviseMemory(ctx, { id, priority: 3, actor: 'user', reason: 'test' });
  recall(ctx, { query: 'heron' });
  archiveMemory(ctx, { id, actor: 'user' } as any);
  expect(row(id).hash).toBe(hash);
});

test('checkFile names the memory whose text changed', async () => {
  const s = seeded(freshDir('hash'), 500);
  hurt.text(s);
  const r = await checkFile(s.path);
  expect([r.ok, r.problems, r.badText.length]).toEqual([false, [], 1]);
  const v = openVault(s.path, APP);
  expect(getMemory(ctxOf(v), { id: r.badText[0] }).body).toContain('XXXX');
  v.close();
});

test('the worker and the service compute the same fingerprint', async () => {
  for (const title of ['"quoted" \\ back', '🦩 emoji', 'line\u2028sep\u2029', 'half \ud83e pair', 'tab\t nul-free \u0001', 'é vs e\u0301']) w({ title });
  expect((await checkFile(vault.path, TEST_KEY)).badText).toEqual([]);
});

test('a damaged memory is not recalled, promoted or given to reflection', () => {
  const rule = w({ kind: 'rule', title: 'rule heron' });
  const lesson = w({ kind: 'lesson', title: 'lesson heron' });
  const fact = w({ title: 'fact heron' });
  const all = () => { const r = recall(ctx, { query: 'heron' }); return [...r.rules, ...r.lessons, ...r.memories].map((m) => m.id).sort(); };
  expect(all()).toEqual([rule, lesson, fact].sort());
  for (const id of [rule, lesson, fact]) mark(id);
  expect(all()).toEqual([]);
  expect(provenLessons(ctx.db)).toEqual([]);
  expect(ctx.db.prepare(`SELECT id FROM memories m WHERE ${USABLE_SQL}`).all()).toEqual([]);
  expect(listRules(ctx, {} as any).items.map((r) => [r.id, r.damaged])).toEqual([[rule, true]]);
});

test('the user editing a damaged memory clears the mark; a model or a change of priority does not', () => {
  const id = w();
  mark(id);
  expect(getMemory(ctx, { id }).damaged).toBe(true);
  reviseMemory(ctx, { id, tags: ['c'], actor: 'model', reason: 'test' });
  reviseMemory(ctx, { id, priority: 2, actor: 'user', reason: 'test' });
  expect(getMemory(ctx, { id }).damaged).toBe(true);
  reviseMemory(ctx, { id, body: 'the heron stands again', actor: 'user', reason: 'test' });
  expect(getMemory(ctx, { id }).damaged).toBeUndefined();
  expect(right(id)).toBe(true);
});

test('an edit by the model never vouches for text that was already damaged', () => {
  const id = w();
  scramble(id);
  reviseMemory(ctx, { id, tags: ['c'], actor: 'model', reason: 'test' });
  expect(row(id).damaged).toBe(1);
});

test('damaged tags do not stop a memory from being read', () => {
  const id = w();
  ctx.db.prepare("UPDATE memories SET tags = '[\"a' WHERE id = ?").run(id);
  expect(getMemory(ctx, { id }).tags).toEqual([]);
});

test('a damaged memory stays marked through an export', () => {
  const id = w();
  mark(id);
  const other = vaultCtx();
  const path = join(freshDir('hashexp'), 'export.json');
  exportVault(ctx, { path });
  importVault(other.ctx, { path });
  expect(getMemory(other.ctx, { id }).damaged).toBe(true);
  other.vault.close();
});
