import { test, expect } from 'vitest';
import { vaultCtx } from './memHarness.js';
import { registerHandlers } from '../src/handlers.js';

const setup = () => {
  const { vault, ctx } = vaultCtx();
  const insert = ctx.db.prepare("INSERT INTO events(id, at, type, memory_id, data_json) VALUES(?, ?, 'written', NULL, '{}')");
  const list = (p: any) => (registerHandlers() as any)['events.list']({ limit: 10, ...p }, ctx);
  return { vault, ctx, list, add: (id: string, at = '2026-06-01T12:00:00.000Z') => insert.run(id, at) };
};

test('after gives what arrived since, whatever the clock and the ids say', () => {
  const { vault, add, list } = setup();
  const start = list({}).head;
  add('B');
  expect(list({ after: start }).items.map((e: any) => e.id)).toEqual(['B']);
  const { head } = list({});
  expect(list({ after: head })).toMatchObject({ items: [], reset: false, head });
  add('A', '2020-01-01T00:00:00.000Z'); // the clock was set back, and the program restarted
  const next = list({ after: head });
  expect(next.items.map((e: any) => e.id)).toEqual(['A']);
  expect(next.reset).toBe(false);
  expect(list({ after: next.head }).items).toEqual([]);
  vault.close();
});

test('newest arrival first, and more than the limit says so', () => {
  const { vault, add, list } = setup();
  const start = list({}).head;
  for (const id of ['C', 'A', 'B']) add(id);
  const two = list({ after: start, limit: 2 });
  expect(two.items.map((e: any) => e.id)).toEqual(['B', 'A']);
  expect(two.nextCursor).not.toBeNull();
  vault.close();
});

test('a mark from a log that was replaced asks for a fresh start', () => {
  const { vault, ctx, add, list } = setup();
  add('A'); add('B');
  const { head } = list({});
  ctx.db.exec('DELETE FROM events');
  add('X'); add('Y'); add('Z');
  expect(list({ after: head })).toMatchObject({ reset: true, items: [] });
  expect(list({ after: 'nonsense' })).toMatchObject({ reset: true, items: [] });
  vault.close();
});
