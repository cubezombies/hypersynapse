import { test, expect } from 'vitest';
import { BRAIN_FLAGS, METHODS } from '@hypersynapse/protocol';
import { vaultCtx } from './memHarness.js';
import { writeMemory, getMemory, listMemories, deleteMemory } from '../src/memory/memories.js';
import { addLink, listLinks } from '../src/memory/links.js';
import { recall } from '../src/recall/recall.js';
import { graphSnapshot } from '../src/graph/graph.js';
import { brainPage, brainConnections } from '../src/brain/brain.js';
import { setSettings } from '../src/settings/settings.js';
import { labelMemory, labelLink, isUnprovenReflection, onTrial, reflectedAmong } from '../src/reflection/labels.js';

const AT = '2026-12-22T10:00:00.000Z';
function pair() {
  const { vault, ctx } = vaultCtx();
  const write = (title: string) => writeMemory(ctx, { kind: 'lesson', title, body: 'garden frost', origin: 'model', trust: 'untrusted' }).memory.id;
  const a = write('labelled');
  const b = write('plain');
  const link = addLink(ctx, { from: a, to: b, type: 'related' }).link.id;
  labelMemory(vault.db, a, { reflectionId: null, reason: 'both speak of frost', at: AT });
  labelLink(vault.db, link, { reflectionId: null, reason: 'same garden', at: AT });
  return { vault, ctx, a, b, link };
}

test('a labelled memory says so everywhere, and any other has no such field', () => {
  const { vault, ctx, a, b } = pair();
  const check = (items: any[]) => {
    expect(items.find((m) => m.id === a).fromReflection).toBe(true);
    expect('fromReflection' in items.find((m) => m.id === b)).toBe(false);
  };
  check([getMemory(ctx, { id: a }), getMemory(ctx, { id: b })]);
  check(listMemories(ctx, {}).items);
  check(recall(ctx, { query: 'garden frost' }).memories);
  check(graphSnapshot(ctx, { mode: 'full' }).nodes);
  const { columns } = brainPage(ctx, { limit: 10 });
  expect(columns.flags[columns.id.indexOf(a)] & BRAIN_FLAGS.reflected).toBe(BRAIN_FLAGS.reflected);
  expect(columns.flags[columns.id.indexOf(b)] & BRAIN_FLAGS.reflected).toBe(0);
  expect(getMemory(ctx, { id: a }).reflection).toEqual({ id: null, at: AT, reason: 'both speak of frost' });
  expect(getMemory(ctx, { id: b }).reflection).toBeUndefined();
  expect(reflectedAmong(vault.db, [a, b])).toEqual(new Set([a]));
  // The published shapes keep the label (zod drops what a schema does not name).
  expect(METHODS['memory.get'].result.parse(getMemory(ctx, { id: a })).fromReflection).toBe(true);
  expect(METHODS.recall.result.parse(recall(ctx, { query: 'garden frost' })).memories.some((m) => m.fromReflection)).toBe(true);
  vault.close();
});

test('a labelled link says so and why', () => {
  const { vault, ctx, a, b, link } = pair();
  addLink(ctx, { from: b, to: a, type: 'about' });
  const items = listLinks(ctx, { memoryId: a }).items;
  expect(items.find((l) => l.id === link)).toMatchObject({ fromReflection: true, reason: 'same garden' });
  expect('fromReflection' in items.find((l) => l.id !== link)!).toBe(false);
  const { links } = brainConnections(ctx, { ids: [a], limit: 10 });
  expect(links.map((l: any) => l.fromReflection)).toEqual([undefined, true]);
  expect(onTrial(vault.db, link)).toBe(true);
  expect(onTrial(vault.db, items.find((l) => l.id !== link)!.id)).toBe(false);
  vault.close();
});

test('unproven means neither proven nor confirmed', () => {
  const { vault, a, b } = pair();
  expect(isUnprovenReflection(vault.db, a)).toBe(true);
  expect(isUnprovenReflection(vault.db, b)).toBe(false);
  vault.db.prepare('INSERT INTO lesson_state(memory_id, proven) VALUES(?, 1) ON CONFLICT(memory_id) DO UPDATE SET proven = 1').run(a);
  expect(isUnprovenReflection(vault.db, a)).toBe(false);
  vault.db.prepare('UPDATE lesson_state SET proven = 0').run();
  vault.db.prepare("UPDATE memories SET trust = 'trusted' WHERE id = ?").run(a);
  expect(isUnprovenReflection(vault.db, a)).toBe(false);
  vault.close();
});

test('deleting a memory removes its label and those of its links', () => {
  const { vault, ctx, a } = pair();
  deleteMemory(ctx, { id: a });
  for (const table of ['reflected_memories', 'reflected_links']) expect(vault.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  vault.close();
});

test('reflection settings have their defaults and ranges', () => {
  const { vault, ctx } = vaultCtx();
  const items = setSettings(ctx, { values: {} }).items.filter((s: any) => s.key.startsWith('reflection.')).map((s: any) => [s.key, s.value]);
  expect(items).toEqual([['reflection.enabled', true], ['reflection.perDay', 10], ['reflection.idleMinutes', 10], ['reflection.keepDays', 30]]);
  const ok = (key: string, value: unknown) => METHODS['settings.set'].params.safeParse({ values: { [key]: value } }).success;
  for (const [key, low, high] of [['reflection.perDay', 1, 100], ['reflection.idleMinutes', 1, 240], ['reflection.keepDays', 7, 365]] as const) {
    expect([low - 1, low, 7.5, high, high + 1].map((v) => ok(key, v))).toEqual([false, true, false, true, false]);
  }
  vault.close();
});
