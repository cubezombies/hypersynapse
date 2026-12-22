import { test, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { METHOD_NAMES, ERROR_CODES, METHODS, PROTOCOL_VERSION } from '../src/index.js';

test('docs/protocol.md documents every method with its scope, and every error code', async () => {
  const md = await readFile('docs/protocol.md', 'utf8');
  for (const name of METHOD_NAMES) {
    expect(md).toContain(`### \`${name}\``);
    expect(md).toContain(`Scope: **${METHODS[name].scope}**`);
  }
  for (const [name, code] of Object.entries(ERROR_CODES)) expect(md).toContain(`| \`${name}\` | ${code} |`);
});

test('the README shows this version, this protocol, and links to files that exist', async () => {
  const md = await readFile('README.md', 'utf8');
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  expect(md).toContain(`badge/version-${version}-`);
  expect(md).toContain(`badge/protocol-${PROTOCOL_VERSION}-`);
  const local = [...md.matchAll(/\]\((?!https?:|#)([^)#]+)/g)].map((m) => m[1]);
  expect(local.length).toBeGreaterThan(5);
  for (const path of local) expect(existsSync(path), path).toBe(true);
});
