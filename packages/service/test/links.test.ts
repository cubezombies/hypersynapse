import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, listMemories } from '../src/memory/memories.js';
import { addLink, removeLink, findNearMatches, listLinks } from '../src/memory/links.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const write = (p: any) => writeMemory(ctx, p);
let n = 0;
const w = (over: any = {}) => write({ kind: 'knowledge', title: `memory number ${++n}`, body: `distinct body ${n}`, origin: 'user', trust: 'trusted', ...over }).memory;
const add = (p: any) => addLink(ctx, p);
const get = (id: string) => getMemory(ctx, { id });
const events = () => (ctx.db.prepare('SELECT type FROM events ORDER BY id').all() as any[]).map((e) => e.type);

test('supersedes marks target superseded', () => {
  const a = w(), b = w();
  add({ from: b.id, to: a.id, type: 'supersedes' });
  expect(get(a.id).status).toBe('superseded');
  expect(events().slice(-2).sort()).toEqual(['linked', 'revised']);
});

test('contradicts changes no status', () => {
  const a = w(), b = w();
  add({ from: b.id, to: a.id, type: 'contradicts' });
  expect(get(a.id).status).toBe('active');
});

test('link to missing id → NOT_FOUND', () => {
  expect(() => add({ from: w().id, to: '01NOPE', type: 'related' })).toThrow(expect.objectContaining({ code: 1003 }));
  expect(() => add({ from: '01NOPE', to: w().id, type: 'related' })).toThrow(expect.objectContaining({ code: 1003 }));
});

test('a memory cannot link to itself', () => {
  const a = w();
  expect(() => add({ from: a.id, to: a.id, type: 'related' })).toThrow(expect.objectContaining({ code: -32602 }));
});

test('duplicate link is idempotent', () => {
  const x = { from: w().id, to: w().id, type: 'related' };
  const l1 = add(x), l2 = add(x);
  expect(l2.link.id).toBe(l1.link.id);
  expect(events().filter((e) => e === 'linked')).toHaveLength(1);
});

test('removing a supersedes link does not re-activate the target', () => {
  const a = w(), b = w();
  const { link } = add({ from: b.id, to: a.id, type: 'supersedes' });
  expect(removeLink(ctx, { id: link.id })).toEqual({ ok: true });
  expect(get(a.id).status).toBe('superseded');
  expect(events().at(-1)).toBe('unlinked');
  expect(() => removeLink(ctx, { id: link.id })).toThrow(expect.objectContaining({ code: 1003 }));
});

test('links named in memory.write use the same semantics', () => {
  const a = w();
  const b = w({ links: [{ to: a.id, type: 'supersedes' }] });
  expect(get(a.id).status).toBe('superseded');
  expect(listMemories(ctx, { status: ['active'] }).items.map((m) => m.id)).toEqual([b.id]);
});

test('write returns near matches for a near-duplicate', () => {
  w({ title: 'Rust ownership rules', body: 'Each value has one owner; moves transfer ownership.' });
  expect(write({ kind: 'knowledge', title: 'Rust ownership', body: 'Each value has exactly one owner.', origin: 'model', trust: 'untrusted' }).nearMatches[0].title).toBe('Rust ownership rules');
});

test('a memory sharing one word is not a near match', () => {
  w({ title: 'Python packaging', body: 'Use a virtual environment for every project.' });
  w({ title: 'Release checklist', body: 'Tag the release and update the changelog.' });
  const r = write({ kind: 'knowledge', title: 'Rust ownership', body: 'Each value has exactly one owner in every scope.', origin: 'model', trust: 'untrusted' });
  expect(r.nearMatches).toEqual([]);
});

test('findNearMatches excludes the given id and scores in 0..1', () => {
  const a = w({ title: 'Docker compose build', body: 'Use plain docker compose build for code changes.' });
  const hits = findNearMatches(ctx.db, { title: 'Docker compose build', body: 'Use plain docker compose build for code changes.' });
  expect(hits[0]).toMatchObject({ id: a.id, kind: 'knowledge' });
  expect(hits[0].score).toBeGreaterThan(0.99);
  expect(hits[0].score).toBeLessThanOrEqual(1);
  expect(findNearMatches(ctx.db, { title: 'Docker compose build', body: 'Use plain docker compose build for code changes.', excludeId: a.id })).toEqual([]);
});

test('links.list returns both directions with the other end', () => {
  const a = w({ title: 'Alpha' }), b = w({ title: 'Beta', kind: 'lesson' }), c = w({ title: 'Gamma' });
  addLink(ctx, { from: a.id, to: b.id, type: 'related' });
  addLink(ctx, { from: c.id, to: a.id, type: 'supersedes' });
  const items = listLinks(ctx, { memoryId: a.id }).items;
  expect(items).toEqual([
    expect.objectContaining({ from: a.id, to: b.id, type: 'related', direction: 'out', other: { id: b.id, title: 'Beta', kind: 'lesson', status: 'active' } }),
    expect.objectContaining({ from: c.id, to: a.id, type: 'supersedes', direction: 'in', other: { id: c.id, title: 'Gamma', kind: 'knowledge', status: 'active' } })
  ]);
  expect(() => listLinks(ctx, { memoryId: 'nope' })).toThrow(expect.objectContaining({ code: 1003 }));
});
