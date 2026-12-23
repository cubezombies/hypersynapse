import { test, expect, beforeEach, afterEach } from 'vitest';
import { SETTING_DEFAULTS } from '@hypersynapse/protocol';
import { vaultCtx } from './memHarness.js';
import { settingsHandlers, getSetting } from '../src/settings/settings.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

let vault: OpenVault;
let ctx: Ctx;
beforeEach(() => ({ vault, ctx } = vaultCtx()));
afterEach(() => vault.close());

const h = settingsHandlers() as Record<string, (p: any, c: Ctx) => unknown>;
const get = () => h['settings.get']({}, ctx) as { items: Array<{ key: string; value: unknown; source: string }> };
const item = (key: string) => get().items.find((i) => i.key === key)!;
const set = (values: Record<string, unknown>, clear?: string[]) => h['settings.set']({ values, ...(clear ? { clear } : {}) }, ctx);
const defaults = (values: Record<string, unknown>) => h['settings.defaults']({ values }, ctx);

test('built-in defaults when nothing is stored', () => {
  const items = get().items;
  expect(items.map((i) => i.key).sort()).toEqual(Object.keys(SETTING_DEFAULTS).sort());
  for (const i of items) {
    expect(i.source).toBe('builtin');
    expect(i.value).toEqual((SETTING_DEFAULTS as Record<string, unknown>)[i.key]);
  }
  expect(getSetting(ctx.db, 'retention.archiveAfterDays')).toBe(90);
  expect(getSetting(ctx.db, 'deletion.enabled')).toBe(false);
});

test('host defaults fill and replace host values but never user values', () => {
  defaults({ 'retention.archiveAfterDays': 30 });
  expect(item('retention.archiveAfterDays')).toMatchObject({ value: 30, source: 'host' });
  defaults({ 'retention.archiveAfterDays': 40 });
  expect(item('retention.archiveAfterDays')).toMatchObject({ value: 40, source: 'host' });
  set({ 'retention.archiveAfterDays': 45 });
  defaults({ 'retention.archiveAfterDays': 60 });
  expect(item('retention.archiveAfterDays')).toMatchObject({ value: 45, source: 'user' });
  set({}, ['retention.archiveAfterDays']);
  expect(item('retention.archiveAfterDays')).toMatchObject({ value: 90, source: 'builtin' });
  defaults({ 'retention.archiveAfterDays': 60 });
  expect(item('retention.archiveAfterDays')).toMatchObject({ value: 60, source: 'host' });
});

test('protected kinds and out-of-range values are refused', () => {
  expect(() => set({ 'retention.kinds': ['episode', 'lesson'] })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => set({ 'deletion.kinds': ['rule'] })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => set({ 'deletion.afterDays': 3 })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => set({ 'retention.archiveAfterDays': 0 })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => set({ 'backup.keepDaily': 101 })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => set({ 'events.compactRecallsAfterDays': -1 })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => set({ 'no.such.key': 1 })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(() => defaults({ 'retention.kinds': ['goal'] })).toThrow(expect.objectContaining({ code: -32602 }));
  expect(item('retention.kinds').source).toBe('builtin');
});

test('learning settings validate', () => {
  const refused = (values: Record<string, unknown>) => expect(() => set(values)).toThrow(expect.objectContaining({ code: -32602 }));
  refused({ 'recall.weights': { similarity: 0, text: 0, confidence: 0, recency: 0 } });
  refused({ 'recall.weights': { similarity: 0.5, text: 0.5, confidence: 0 } });
  refused({ 'recall.weights': { similarity: 1.5, text: 0.3, confidence: 0.1, recency: 0.1 } });
  refused({ 'lessons.share': 0.6 });
  refused({ 'associations.step': 0 });
  set({ 'lessons.promotePerDay': 0 });
  expect(getSetting(ctx.db, 'lessons.promotePerDay')).toBe(0);
  const learning = Object.fromEntries(Object.entries(SETTING_DEFAULTS).filter(([k]) => /^(recall|feedback|lessons|associations)\./.test(k)));
  expect(learning).toEqual({
    'recall.tokenBudget': 2000, 'recall.limit': 20,
    'recall.weights': { similarity: 0.5, text: 0.3, confidence: 0.1, recency: 0.1 }, 'recall.recencyDays': 90,
    'feedback.helpfulStep': 0.05, 'feedback.unhelpfulStep': 0.1,
    'lessons.promoteAfter': 3, 'lessons.demoteAfterUnhelpful': 2, 'lessons.promotePerDay': 5, 'lessons.reserved': 3, 'lessons.share': 0.15,
    'associations.enabled': true, 'associations.step': 0.2, 'associations.spread': 0.3, 'associations.spreadFrom': 5, 'associations.fadeDays': 60
  });
});
