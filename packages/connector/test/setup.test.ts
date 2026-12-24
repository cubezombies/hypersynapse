import { chmodSync, existsSync, statSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { findClaude, setupPlan } from '../src/setup.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
let user: string;
beforeEach(() => { user = join(ROOT, 'tmp', `setup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`); mkdirSync(user, { recursive: true }); });
afterEach(() => rmSync(user, { recursive: true, force: true }));

const self = { command: 'C:/Tools/hyper synapse/service.exe', args: [], version: '1.2.3' };
const plan = (tool: string, more: object = {}) => setupPlan(tool, { self, home: join(user, 'memory'), user, env: { PATH: '' }, ...more });
const put = (path: string, text: string) => { mkdirSync(dirname(join(user, path)), { recursive: true }); writeFileSync(join(user, path), text); };
const json = (path: string) => JSON.parse(readFileSync(join(user, path), 'utf8'));

test('nothing is written before it is run', () => {
  for (const tool of ['claude-code', 'opencode', 'grok']) expect(plan(tool).changes.length).toBeGreaterThan(0);
  expect(readdirSync(user)).toEqual([]);
  expect(() => plan('vim')).toThrow('claude-code, opencode, grok');
});

test("Grok Build: others' entries stay, twice is once, and removing leaves what was there", async () => {
  const servers = { mcpServers: { other: { command: 'x' } }, more: 1 };
  const hooks = { version: 1, hooks: { stop: [{ command: 'mine.sh' }], preToolUse: [{ command: 'look' }] } };
  put('.cursor/mcp.json', `\uFEFF${JSON.stringify(servers)}`);
  put('.cursor/hooks.json', JSON.stringify(hooks));
  await plan('grok').run();
  await plan('grok', { self: { ...self, command: 'D:/moved/service.exe' }, home: join(user, 'elsewhere') }).run();
  expect(json('.cursor/mcp.json')).toMatchObject({ more: 1, mcpServers: { other: { command: 'x' }, hypersynapse: { command: 'D:/moved/service.exe' } } });
  const now = json('.cursor/hooks.json').hooks;
  expect(now.preToolUse).toEqual(hooks.hooks.preToolUse);
  expect(now.stop).toHaveLength(2);
  expect(now.stop[0]).toEqual({ command: 'mine.sh' });
  expect(now.stop[1].command).toContain('D:/moved');
  expect(existsSync(join(user, '.grok/hooks/hypersynapse.json'))).toBe(true);
  await plan('grok', { remove: true }).run();
  expect([json('.cursor/mcp.json'), json('.cursor/hooks.json')]).toEqual([servers, hooks]);
  expect(readdirSync(join(user, '.grok/hooks'))).toEqual([]);
});

test('Grok Build: settings that cannot be read are left alone, all of them', () => {
  put('.cursor/hooks.json', '{ "hooks": { // mine\n } }');
  expect(() => plan('grok')).toThrow('nothing was changed');
  expect(existsSync(join(user, '.cursor/mcp.json'))).toBe(false);
});

test('removing what was never set up makes no files', async () => {
  for (const tool of ['claude-code', 'opencode', 'grok']) await plan(tool, { remove: true }).run();
  expect(readdirSync(user)).toEqual([]);
});

test('opencode: one file, where its settings lie', async () => {
  await plan('opencode', { env: { XDG_CONFIG_HOME: join(user, 'cfg') } }).run();
  const file = join(user, 'cfg', 'opencode', 'plugins', 'hypersynapse.js');
  expect(readFileSync(file, 'utf8')).toContain('hyper synapse/service.exe');
  await plan('opencode', { env: { XDG_CONFIG_HOME: join(user, 'cfg') }, remove: true }).run();
  expect(existsSync(file)).toBe(false);
});

test('Claude Code that is not found: the plugin is written, and the user is told what to type', async () => {
  const p = plan('claude-code');
  await p.run();
  expect(existsSync(join(user, 'memory/claude-code/.claude-plugin/marketplace.json'))).toBe(true);
  expect(p.then).toContain(`/plugin marketplace add ${join(user, 'memory', 'claude-code')}`);
});

test('the newest Claude Code of the editor is found, and one on the PATH comes first', () => {
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const v of ['2.1.9', '2.1.10']) put(`.vscode/extensions/anthropic.claude-code-${v}/resources/native-binary/${name}`, '');
  expect(findClaude({ PATH: '' }, user)).toContain('2.1.10');
  put(`bin/${name}`, '');
  expect(findClaude({ Path: join(user, 'bin') }, user)).toBe(join(user, 'bin', name));
});

test.skipIf(process.platform === 'win32')('settings that only the user may read stay so', async () => {
  put('.cursor/mcp.json', '{}');
  chmodSync(join(user, '.cursor/mcp.json'), 0o600);
  await plan('grok').run();
  expect(statSync(join(user, '.cursor/mcp.json')).mode & 0o777).toBe(0o600);
});

test.each([['mcp.json', '{"mcpServers":[1]}'], ['hooks.json', '{"hooks":["x"]}'], ['hooks.json', '{"hooks":{"stop":"x"}}']])('Grok Build: %s of another shape is left alone: %s', (name, text) => {
  put(`.cursor/${name}`, text);
  expect(() => plan('grok')).toThrow('nothing was changed');
});

/** A Claude Code that says a version, and fails at whatever is in `CLAUDE_FAILS`. */
const fakeClaude = (version: string) => {
  const js = join(user, 'fake.mjs');
  writeFileSync(js, `if (process.argv[2] === '--version') console.log('${version} (Claude Code)'); else if (process.env.CLAUDE_FAILS && process.argv.includes(process.env.CLAUDE_FAILS)) { console.log('no way'); process.exit(1); }`);
  mkdirSync(join(user, 'bin'), { recursive: true });
  if (process.platform === 'win32') writeFileSync(join(user, 'bin', 'claude.cmd'), `@"${process.execPath}" "${js}" %*\r\n`);
  else { writeFileSync(join(user, 'bin', 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`); chmodSync(join(user, 'bin', 'claude'), 0o755); }
  return { ...process.env, PATH: join(user, 'bin'), Path: undefined };
};

test('a Claude Code that is too old is refused before anything is written', async () => {
  await expect(plan('claude-code', { env: fakeClaude('2.1.138') }).run()).rejects.toThrow('2.1.139');
  expect(existsSync(join(user, 'memory'))).toBe(false);
  await plan('claude-code', { env: fakeClaude('2.1.139') }).run();
  expect(existsSync(join(user, 'memory/claude-code'))).toBe(true);
});

test('a plugin that Claude Code does not let go of is reported, and its files stay', async () => {
  const env = fakeClaude('2.2.0');
  await plan('claude-code', { env }).run();
  await expect(plan('claude-code', { remove: true, env: { ...env, CLAUDE_FAILS: 'uninstall' } }).run()).rejects.toThrow('no way');
  expect(existsSync(join(user, 'memory/claude-code'))).toBe(true);
  await plan('claude-code', { remove: true, env }).run();
  expect(existsSync(join(user, 'memory/claude-code'))).toBe(false);
});
