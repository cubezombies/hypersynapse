import { test, expect, beforeEach, afterEach } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, memoryHistory } from '../src/memory/memories.js';
import { addLink } from '../src/memory/links.js';
import { recall } from '../src/recall/recall.js';
import { listRules, approveRule, rejectRule } from '../src/rules/rules.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const w = (over: any) => writeMemory(ctx, { body: 'b', origin: 'user', trust: 'trusted', ...over }).memory;
const modelRule = (title = 'Run tests first') => w({ kind: 'rule', title, origin: 'model', trust: 'trusted' });
const userRule = () => w({ kind: 'rule', title: 'Never push to main' });
const approve = (id: string) => approveRule(ctx, { id });
const reject = (p: any) => rejectRule(ctx, p);
const list = (p: any) => listRules(ctx, p);
const events = () => (ctx.db.prepare('SELECT type FROM events ORDER BY id').all() as any[]).map((e) => e.type);

test('approve proposed rule makes it binding in recall', () => {
  const r = modelRule();
  expect(recall(ctx, { query: 'x', tokenBudget: 1000 }).rules.map((x) => x.id)).not.toContain(r.id);
  const approved = approve(r.id).memory;
  expect(approved).toMatchObject({ status: 'active', trust: 'trusted' });
  expect(recall(ctx, { query: 'x', tokenBudget: 1000 }).rules.map((x) => x.id)).toContain(r.id);
  expect(memoryHistory(ctx, { id: r.id }).items[0]).toMatchObject({ actor: 'user', reason: 'approved' });
  expect(events().at(-1)).toBe('rule_approved');
});

test('cannot approve an active rule or a non-rule', () => {
  expect(() => approve(userRule().id)).toThrow(expect.objectContaining({ code: -32602, data: { status: 'active' } }));
  expect(() => approve(w({ kind: 'lesson', title: 'L' }).id)).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => approve('missing')).toThrow(expect.objectContaining({ code: 1003 }));
});

test('reject archives and records why', () => {
  const r = modelRule();
  reject({ id: r.id, reason: 'too strict' });
  expect(getMemory(ctx, { id: r.id }).status).toBe('archived');
  expect(memoryHistory(ctx, { id: r.id }).items[0].reason).toBe('too strict');
  expect(events().at(-1)).toBe('rule_rejected');
  expect(() => reject({ id: r.id })).toThrow(expect.objectContaining({ code: -32602 }));
});

test('list shows the lessons that motivated a proposal', () => {
  const L = w({ kind: 'lesson', title: 'Pushed broken build' }).id;
  const R = modelRule().id;
  addLink(ctx, { from: R, to: L, type: 'derived_from' });
  const items = list({ status: 'proposed' }).items;
  expect(items).toHaveLength(1);
  expect(items[0].motivatedBy[0]).toEqual({ id: L, title: 'Pushed broken build', kind: 'lesson' });
});

test('list filters by status and defaults to active and proposed', () => {
  userRule();
  modelRule('A');
  const archived = modelRule('B');
  reject({ id: archived.id });
  expect(list({ status: 'active' }).items).toHaveLength(1);
  expect(list({}).items).toHaveLength(2);
});

// Review 2026-12-22, item 16.
test('a reject reason carrying a credential is refused and the rule stays proposed', () => {
  const r = modelRule();
  const token = ['gh', 'p_', 'x'.repeat(36)].join('');
  expect(() => rejectRule(ctx, { id: r.id, reason: `leaked ${token}` })).toThrow(expect.objectContaining({ code: 1001 }));
  expect(getMemory(ctx, { id: r.id }).status).toBe('proposed');
});
