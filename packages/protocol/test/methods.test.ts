import { test, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { METHODS, PROTOCOL_VERSION } from '../src/index.js';

test('memory.write params reject rule-shaped garbage', () => {
  const p = METHODS['memory.write'].params;
  expect(p.safeParse({ kind: 'rule', title: 'x', body: 'y', origin: 'user', trust: 'trusted' }).success).toBe(true);
  expect(p.safeParse({ kind: 'nonsense', title: 'x', body: 'y' }).success).toBe(false);
  expect(p.safeParse({ kind: 'knowledge', title: 'x'.repeat(301), body: 'y', origin: 'user', trust: 'trusted' }).success).toBe(false);
});

test('scopes: model cannot approve rules or delete', () => {
  expect(METHODS['rules.approve'].scope).toBe('user');
  expect(METHODS['memory.delete'].scope).toBe('user');
  expect(METHODS['recall'].scope).toBe('model');
});

test('emitted JSON Schema lists every method', async () => {
  const schema = JSON.parse(await readFile('packages/protocol/schema/protocol.json', 'utf8'));
  expect(Object.keys(schema.methods).sort()).toEqual(Object.keys(METHODS).sort());
  expect(schema.protocolVersion).toBe(PROTOCOL_VERSION);
});
