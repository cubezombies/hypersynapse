import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { METHOD_NAMES, METHODS, type MethodName } from '@hypersynapse/protocol';
import { createVault, formatForPrompt, readAnswer, reflectionPrompt, type Vault } from '../src/index.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const FIXTURES = join(ROOT, 'packages', 'protocol', 'fixtures');
const read = (name: string) => (existsSync(join(FIXTURES, name)) ? JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) : null);
const cases = read('prompt-cases.json') ?? { recall: [], reflection: [], answers: [] };
const api = read('client-api.json') ?? { model: {}, user: {}, notOffered: [] };

describe('the shared examples every client is tested against', () => {
  test('there are enough of them', () => {
    expect(cases.recall.length).toBeGreaterThanOrEqual(40);
    expect(cases.reflection.length).toBeGreaterThanOrEqual(5);
    expect(cases.answers.length).toBeGreaterThanOrEqual(12);
  });
  test('the prompt text matches', () => {
    for (const c of cases.recall) expect(formatForPrompt(c.recall), c.name).toBe(c.expected);
  });
  test('a memory of nothing but line breaks costs no time', () => {
    const body = '\n'.repeat(65_536);
    const from = performance.now();
    for (const kind of ['knowledge', 'preference']) formatForPrompt({ ...cases.recall[0].recall, memories: [{ id: 'm', kind, title: 't', body, trust: 'trusted' }] });
    expect(performance.now() - from).toBeLessThan(200);
  });
  test('the reflection prompt matches', () => {
    for (const c of cases.reflection) expect(reflectionPrompt(c.task), c.name).toBe(c.expected);
  });
  test('answers are read the same', () => {
    for (const c of cases.answers) expect(readAnswer(c.reply), c.name).toEqual(c.expected);
  });
});

describe('the shared list of methods', () => {
  let vault: Vault;
  beforeAll(async () => {
    const dir = join(ROOT, 'tmp', `shared-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    vault = await createVault({ command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')], vaultPath: join(dir, 'vault.db'), appId: 'test' });
  }, 30_000);
  afterAll(() => vault?.close());

  test('both APIs offer exactly these', () => {
    expect(Object.keys(vault.modelApi).sort()).toEqual(Object.keys(api.model).sort());
    expect(Object.keys(vault.userApi).sort()).toEqual([...Object.keys(api.user), 'call'].sort());
  });
  test('every protocol method is offered or listed as not offered', () => {
    expect([...new Set([...Object.values(api.model), ...Object.values(api.user), ...api.notOffered])].sort()).toEqual([...METHOD_NAMES].sort());
    for (const m of Object.values(api.model) as MethodName[]) expect(METHODS[m].scope, m).toBe('model');
  });
});
