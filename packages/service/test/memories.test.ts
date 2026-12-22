import { test, expect, beforeEach, afterEach, describe } from 'vitest';
import { vaultCtx, catchErr } from './memHarness.js';
import { writeMemory, getMemory, listMemories, reviseMemory, memoryHistory, archiveMemory, deleteMemory, restoreMemory, confirmMemory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const write = (p: any) => writeMemory(ctx, p);
const w = (over: any = {}) => write({ kind: 'knowledge', title: 'Tabs vs spaces', body: 'The repo uses two spaces.', origin: 'user', trust: 'trusted', ...over }).memory;
const get = (id: string) => getMemory(ctx, { id });
const revise = (p: any) => reviseMemory(ctx, p);
const history = (id: string) => memoryHistory(ctx, { id }).items;
const del = (id: string) => deleteMemory(ctx, { id });
const rawEvents = () => ctx.db.prepare('SELECT * FROM events').all();

test('user rule is active, model rule is proposed', () => {
  expect(write({ kind: 'rule', title: 'Never push to main', body: '…', origin: 'user', trust: 'trusted' }).memory.status).toBe('active');
  expect(write({ kind: 'rule', title: 'Run tests first', body: '…', origin: 'model', trust: 'trusted' }).memory.status).toBe('proposed');
});

test('a user rule from untrusted content is refused', () => {
  expect(() => write({ kind: 'rule', title: 't', body: 'b', origin: 'user', trust: 'untrusted' })).toThrow(expect.objectContaining({ code: 1002 }));
});

// Review 2026-12-22, item 2: the model cannot vouch for itself.
test('a model rule is stored untrusted and proposed', () => {
  expect(write({ kind: 'rule', title: 't', body: 'b', origin: 'model', trust: 'untrusted' }).memory).toMatchObject({ status: 'proposed', trust: 'untrusted' });
});

test('model writes are stored untrusted even when they claim trusted', () => {
  expect(write({ kind: 'knowledge', title: 'k', body: 'b', origin: 'model', trust: 'trusted' }).memory.trust).toBe('untrusted');
  expect(write({ kind: 'rule', title: 'r', body: 'b', origin: 'model', trust: 'trusted' }).memory.trust).toBe('untrusted');
});

test('secret refused, value not echoed', () => {
  const key = ['s', 'k-', 'abcdefghijklmnopqrstuvwx'].join('');
  const e = catchErr(() => write({ kind: 'knowledge', title: 'k', body: `key ${key}`, origin: 'model', trust: 'untrusted' }));
  expect(e.code).toBe(1001);
  expect(e.data).toEqual({ type: 'openai_key' });
  expect(JSON.stringify({ message: e.message, data: e.data })).not.toContain('sk-abc');
  expect(listMemories(ctx, {}).items).toHaveLength(0);
});

test('secret in tags refused', () => {
  const key = ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join('');
  expect(() => w({ tags: [key] })).toThrow(expect.objectContaining({ code: 1001 }));
});

test('initial confidence by origin/trust', () => {
  expect(w({ origin: 'user', trust: 'trusted' }).confidence).toBe(0.9);
  expect(w({ origin: 'model', trust: 'trusted' }).confidence).toBe(0.4); // the model cannot vouch for itself (review 2026-12-22);
  expect(w({ origin: 'model', trust: 'untrusted' }).confidence).toBe(0.4);
  expect(w({ origin: 'import', trust: 'trusted', confidence: 0.77 }).confidence).toBe(0.77);
});

test('write returns the full record and a written event without content', () => {
  const m = w({ tags: ['style'], priority: 2 });
  expect(m).toMatchObject({ kind: 'knowledge', tags: ['style'], priority: 2, appId: 'vy', recallCount: 0, lastRecalledAt: null, helpfulCount: 0, unhelpfulCount: 0 });
  expect(get(m.id)).toEqual(m);
  const events = rawEvents() as any[];
  expect(events.map((e) => e.type)).toEqual(['written']);
  expect(events[0].data_json).not.toContain('Tabs');
});

test('write with links to a missing id fails as a whole', () => {
  expect(() => w({ links: [{ to: 'nope', type: 'related' }] })).toThrow(expect.objectContaining({ code: 1003 }));
  expect(listMemories(ctx, {}).items).toHaveLength(0);
});

test('revise records history', () => {
  const m = w();
  const r = revise({ id: m.id, body: 'new', reason: 'fix', actor: 'user' }).memory;
  expect(r.body).toBe('new');
  expect(r.updatedAt >= m.updatedAt).toBe(true);
  const h = history(m.id);
  expect(h[0].changes.body).toEqual({ from: m.body, to: 'new' });
  expect(h[0]).toMatchObject({ actor: 'user', reason: 'fix' });
});

test('revise re-runs the secret scan', () => {
  const m = w();
  const token = ['gh', 'p_', 'x'.repeat(36)].join('');
  expect(() => revise({ id: m.id, body: `now ${token}`, reason: 'oops', actor: 'model' })).toThrow(expect.objectContaining({ code: 1001 }));
  expect(get(m.id).body).toBe(m.body);
});

// Review 2026-12-22, item 16.
test('a revision reason carrying a credential is refused', () => {
  const m = w();
  const token = ['gh', 'p_', 'x'.repeat(36)].join('');
  expect(() => revise({ id: m.id, body: 'new body', reason: `token ${token}`, actor: 'user' })).toThrow(expect.objectContaining({ code: 1001 }));
  expect(get(m.id).body).toBe(m.body);
});

test('archive sets status and records it', () => {
  const m = w();
  expect(archiveMemory(ctx, { id: m.id }).memory.status).toBe('archived');
  expect(history(m.id)[0].changes.status).toEqual({ from: 'active', to: 'archived' });
});

test('delete leaves only a content-free tombstone', () => {
  const m = w({ title: 'SECRET-ISH TITLE' });
  revise({ id: m.id, body: 'SECRET-ISH BODY', reason: 'r', actor: 'user' });
  del(m.id);
  expect(() => get(m.id)).toThrow(expect.objectContaining({ code: 1003 }));
  expect(JSON.stringify(rawEvents())).not.toContain('SECRET-ISH');
  expect(ctx.db.prepare('SELECT count(*) AS n FROM revisions').get()).toEqual({ n: 0 });
  expect(ctx.db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH '\"SECRET\"'").get()).toEqual({ n: 0 });
  expect((rawEvents() as any[]).at(-1)).toMatchObject({ type: 'deleted', memory_id: m.id, data_json: JSON.stringify({ kind: 'knowledge' }) });
});

test('missing ids → NOT_FOUND', () => {
  for (const fn of [() => get('x'), () => del('x'), () => archiveMemory(ctx, { id: 'x' }), () => revise({ id: 'x', body: 'b', reason: 'r', actor: 'user' }), () => memoryHistory(ctx, { id: 'x' })]) {
    expect(fn).toThrow(expect.objectContaining({ code: 1003 }));
  }
});

test('list paginates with cursor', () => {
  for (let i = 0; i < 150; i += 1) w({ title: `m${i}` });
  const first = listMemories(ctx, { limit: 100 });
  expect(first.items).toHaveLength(100);
  expect(first.nextCursor).toBeTruthy();
  const second = listMemories(ctx, { limit: 100, cursor: first.nextCursor! });
  expect(second.items).toHaveLength(50);
  expect(second.nextCursor).toBeNull();
  const ids = new Set([...first.items, ...second.items].map((m) => m.id));
  expect(ids.size).toBe(150);
  expect(listMemories(ctx, {}).items).toHaveLength(100);
});

test('list filters by kind, status, trust and tags', () => {
  w({ kind: 'lesson', tags: ['a', 'b'] });
  w({ kind: 'lesson', tags: ['a'], origin: 'model', trust: 'untrusted' });
  w({ kind: 'rule', origin: 'model', trust: 'trusted' });
  expect(listMemories(ctx, { kinds: ['lesson'] }).items).toHaveLength(2);
  expect(listMemories(ctx, { tags: ['a', 'b'] }).items).toHaveLength(1);
  expect(listMemories(ctx, { trust: ['untrusted'] }).items).toHaveLength(2);
  expect(listMemories(ctx, { status: ['proposed'] }).items).toHaveLength(1);
});

test('write is atomic: a failing link leaves no memory and no written event', () => {
  expect(() => w({ links: [{ to: 'missing-id', type: 'about' }] })).toThrow();
  expect(listMemories(ctx, {}).items).toHaveLength(0);
  expect(rawEvents()).toHaveLength(0);
});

// Review 2026-12-22, item 1: a user-scope way back from superseded or archived.
describe('memory.restore', () => {
  test('restores a superseded memory to active, with a revision', () => {
    const a = w(), b = w();
    addLink(ctx, { from: b.id, to: a.id, type: 'supersedes' });
    const { memory } = restoreMemory(ctx, { id: a.id });
    expect(memory.status).toBe('active');
    expect(memoryHistory(ctx, { id: a.id }).items.find((r) => r.reason === 'restored')).toEqual(expect.objectContaining({ actor: 'user', changes: { status: { from: 'superseded', to: 'active' } } }));
  });

  test('restores an archived memory', () => {
    const a = w();
    archiveMemory(ctx, { id: a.id });
    expect(restoreMemory(ctx, { id: a.id }).memory.status).toBe('active');
  });

  test('an untrusted rule comes back as proposed, never active', () => {
    const r = w({ kind: 'rule', origin: 'model', trust: 'trusted' });
    ctx.db.prepare("UPDATE memories SET trust = 'untrusted' WHERE id = ?").run(r.id); // as an old import could leave it
    archiveMemory(ctx, { id: r.id });
    expect(restoreMemory(ctx, { id: r.id }).memory.status).toBe('proposed');
  });

  test('restoring an active memory is refused', () => {
    expect(() => restoreMemory(ctx, { id: w().id })).toThrow(expect.objectContaining({ code: -32602 }));
  });
});

// Review 2026-12-22, item 9: the user can vouch for something the model learned.
describe('memory.confirm', () => {
  test('marks an untrusted memory trusted, with a user revision', () => {
    const m = w({ origin: 'model', trust: 'untrusted' });
    expect(confirmMemory(ctx, { id: m.id }).memory.trust).toBe('trusted');
    expect(history(m.id).find((r) => r.reason === 'confirmed by the user')).toMatchObject({ actor: 'user', changes: { trust: { from: 'untrusted', to: 'trusted' } } });
  });

  test('a rule is confirmed by approving it, not here', () => {
    const r = w({ kind: 'rule', origin: 'model' });
    expect(() => confirmMemory(ctx, { id: r.id })).toThrow(expect.objectContaining({ code: -32602 }));
  });
});

// Review 2026-12-22, item 12: the timeline looks up a page of memories in one call.
test('list by ids returns just those memories, whatever their status', () => {
  const a = w(), b = w(), c = w();
  archiveMemory(ctx, { id: b.id });
  expect(listMemories(ctx, { ids: [a.id, b.id, 'missing'] }).items.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
  expect(listMemories(ctx, { ids: [c.id] }).items).toHaveLength(1);
});
