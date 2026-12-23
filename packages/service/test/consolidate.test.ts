import { test, expect, beforeEach, afterEach } from 'vitest';
import { ERROR_CODES } from '@hypersynapse/protocol';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, memoryHistory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import { putEmbedding } from '../src/embeddings/embeddings.js';
import { isProtected } from '../src/retention/eligibility.js';
import { retentionCandidates, consolidate } from '../src/retention/consolidate.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const DAY = 86_400_000;
let vault: OpenVault;
let ctx: Ctx;
let clock: number;
beforeEach(() => {
  ({ vault, ctx } = vaultCtx());
  clock = Date.parse('2026-06-01T00:00:00.000Z');
  ctx.now = () => new Date(clock);
});
afterEach(() => vault.close());

let n = 0;
const w = (over: any = {}) => writeMemory(ctx, { kind: 'episode', title: `ep ${++n}`, body: `episode body ${n}`, origin: 'model', trust: 'untrusted', ...over }).memory;
const age = () => { clock += 91 * DAY; };
const snapshot = () => ({
  memories: ctx.db.prepare('SELECT id, status FROM memories ORDER BY id').all(),
  links: ctx.db.prepare('SELECT COUNT(*) AS c FROM links').get(),
  revisions: ctx.db.prepare('SELECT COUNT(*) AS c FROM revisions').get()
});
const code = (fn: () => unknown) => { try { fn(); } catch (e: any) { return e.code; } return null; };

test('groups by shared goal, then entity, then similarity', () => {
  const goal = w({ kind: 'goal', title: 'ship it' });
  const entity = w({ kind: 'entity', title: 'Dana' });
  const g = [w(), w()];
  for (const m of g) addLink(ctx, { from: m.id, to: goal.id, type: 'part_of' });
  const e = [w(), w()];
  for (const m of e) addLink(ctx, { from: m.id, to: entity.id, type: 'about' });
  // A memory linked to both goes with the goal, never in two groups.
  addLink(ctx, { from: g[0].id, to: entity.id, type: 'about' });
  const s = [w(), w(), w()];
  putEmbedding(ctx.db, s[0].id, 'm', [1, 0]);
  putEmbedding(ctx.db, s[1].id, 'm', [0.95, 0.31]);
  putEmbedding(ctx.db, s[2].id, 'm', [0, 1]);
  age();

  const { groups } = retentionCandidates(ctx, { minGroupSize: 2 });
  const sorted = (ids: string[]) => [...ids].sort();
  expect(groups.map((x) => ({ ...x, memoryIds: sorted(x.memoryIds) }))).toEqual([
    { basis: 'goal', anchorId: goal.id, memoryIds: sorted(g.map((m) => m.id)) },
    { basis: 'entity', anchorId: entity.id, memoryIds: sorted(e.map((m) => m.id)) },
    { basis: 'similarity', anchorId: null, memoryIds: sorted([s[0].id, s[1].id]) }
  ]);
  // With the default size of 3 the goal pair is too small, so the memory linked to both joins the entity group.
  expect(retentionCandidates(ctx, {}).groups.map((x) => ({ ...x, memoryIds: sorted(x.memoryIds) }))).toEqual([
    { basis: 'entity', anchorId: entity.id, memoryIds: sorted([...e.map((m) => m.id), g[0].id]) }
  ]);
  expect(retentionCandidates(ctx, { minGroupSize: 2, limit: 1 }).groups).toHaveLength(1);
});

test('consolidate writes an untrusted model summary linked derived_from each source and archives them with the policy reason, in one transaction', () => {
  const sources = [w(), w(), w()];
  age();
  const r = consolidate(ctx, { summary: { kind: 'lesson', title: 'what the week taught', body: 'three episodes, one lesson' }, sourceIds: sources.map((m) => m.id) });
  expect(r.archived).toBe(3);
  expect(r.memory).toMatchObject({ kind: 'lesson', origin: 'model', trust: 'untrusted', status: 'active' });
  const links = ctx.db.prepare('SELECT type, to_id FROM links WHERE from_id = ?').all(r.memory.id) as any[];
  expect(links.map((l) => [l.type, l.to_id]).sort()).toEqual(sources.map((m) => ['derived_from', m.id]).sort());
  for (const m of sources) {
    expect(getMemory(ctx, { id: m.id }).status).toBe('archived');
    const last = memoryHistory(ctx, { id: m.id }).items[0];
    expect(last).toMatchObject({ actor: 'policy', reason: `consolidated into ${r.memory.id}` });
  }
});

test('consolidate refuses protected or non-candidate sources and changes nothing', () => {
  const ok = [w(), w()];
  const lesson = w({ kind: 'lesson' });
  const userEpisode = w({ origin: 'user', trust: 'trusted' });
  age();
  const fresh = w(); // written now: not old enough to be a candidate
  const before = snapshot();
  const summary = { kind: 'knowledge' as const, title: 'sum', body: 'summary body' };

  expect(code(() => consolidate(ctx, { summary, sourceIds: [...ok.map((m) => m.id), lesson.id] }))).toBe(ERROR_CODES.NOT_ALLOWED);
  expect(code(() => consolidate(ctx, { summary, sourceIds: [...ok.map((m) => m.id), userEpisode.id] }))).toBe(ERROR_CODES.NOT_ALLOWED);
  expect(code(() => consolidate(ctx, { summary, sourceIds: [...ok.map((m) => m.id), fresh.id] }))).toBe(ERROR_CODES.INVALID_PARAMS);
  expect(code(() => consolidate(ctx, { summary, sourceIds: [ok[0].id, ok[0].id] }))).toBe(ERROR_CODES.INVALID_PARAMS);
  expect(code(() => consolidate(ctx, { summary, sourceIds: [ok[0].id, '01NOSUCHMEMORY0000000000000'] }))).toBe(ERROR_CODES.NOT_FOUND);
  expect(snapshot()).toEqual(before);
});

test('the summary lesson is protected; its sources are not', () => {
  const sources = [w(), w()];
  age();
  const r = consolidate(ctx, { summary: { kind: 'lesson', title: 'lesson', body: 'learned' }, sourceIds: sources.map((m) => m.id) });
  expect(isProtected(ctx.db, r.memory.id)).toBe(true);
  // derived_from links from a protected memory do not protect their targets.
  for (const m of sources) expect(isProtected(ctx.db, m.id)).toBe(false);
});
