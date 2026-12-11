import { test, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { METHOD_NAMES, ERROR_CODES, METHODS } from '../src/index.js';

test('docs/protocol.md documents every method with its scope, and every error code', async () => {
  const md = await readFile('docs/protocol.md', 'utf8');
  for (const name of METHOD_NAMES) {
    expect(md).toContain(`### \`${name}\``);
    expect(md).toContain(`Scope: **${METHODS[name].scope}**`);
  }
  for (const [name, code] of Object.entries(ERROR_CODES)) expect(md).toContain(`| \`${name}\` | ${code} |`);
});
