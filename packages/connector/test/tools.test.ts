import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { launchHub } from '../src/commands.js';
import { connectHub, type HubClient } from '../src/hubClient.js';
import { setupPlan } from '../src/setup.js';
import { scriptedModel } from './fixtures/model.js';

// The real coding tools, each with empty settings of its own and a scripted model. Name their programs to run these:
const { HYPERSYNAPSE_TEST_CLAUDE: CLAUDE, HYPERSYNAPSE_TEST_OPENCODE: OPENCODE } = process.env;
const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const self = { command: process.execPath, args: ['--import', `file:///${join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs').replaceAll('\\', '/')}`, join(ROOT, 'packages', 'service', 'src', 'program.ts')], version: '0.0.1' };
const COMMANDS = ['no_such_program | sort', 'exit 3', 'echo fine'];
let dir: string;
let home: string;
let shop: string;
let model: Awaited<ReturnType<typeof scriptedModel>>;
let hub: HubClient;
let project: string;

const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
/** Nothing of the person who runs the tests: no account, no settings, no plugins. */
const clean = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|OPENCODE|HYPERSYNAPSE|XDG)/i.test(k))), HOME: dir, USERPROFILE: dir, PWD: shop, HYPERSYNAPSE_HUB_IDLE_MS: '2000' });
const run = (program: string, args: string[], env: object) => new Promise<string>((done, fail) => {
  const child = execFile(program, args, { cwd: shop, env: { ...clean(), ...env }, timeout: 60_000, windowsHide: true }, (error, out, err) => (error ? fail(new Error(`${error.message}\n${out}\n${err}`)) : done(out + err)));
  child.stdin?.end();
});

beforeEach(async () => {
  dir = join(ROOT, 'tmp', `tools-${process.pid}-${Date.now()}`);
  [home, shop] = [join(dir, 'home'), join(dir, 'shop')];
  if (!CLAUDE && !OPENCODE) return;
  mkdirSync(shop, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: shop });
  model = await scriptedModel(COMMANDS);
  process.env.HYPERSYNAPSE_HUB_IDLE_MS = '2000';
  hub = await connectHub({ home, launch: () => launchHub(self, home) });
  project = (await hub.project(shop)).id;
  await hub.of(project).call('memory.write', { kind: 'lesson', title: 'Cloud shop deploys', body: 'Deploy the shop with the blue script.', origin: 'user', trust: 'trusted' });
}, 30_000);
afterEach(async () => {
  hub?.close();
  model?.close();
  for (let left = 300; ; left -= 1) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
}, 30_000);

/** The model was given the lesson, once, and what went wrong was counted. */
async function expectRemembered(client: string) {
  expect(JSON.stringify(model.asked[0].messages).split('blue script')).toHaveLength(2);
  // What was said before stays as it was, so that the model need not read it again.
  expect(JSON.stringify(model.asked.at(-1).messages.slice(0, 2)).split('blue script').length).toBe(JSON.stringify(model.asked[0].messages.slice(0, 2)).split('blue script').length);
  const episodes = async () => (await hub.of(project).call('memory.list', { kinds: ['episode'] })).items;
  await expect.poll(async () => (await episodes()).length, { timeout: 15_000 }).toBe(1);
  const { experience, tags } = await hub.of(project).call('memory.get', { id: (await episodes())[0].id });
  expect(tags).toContain(client);
  expect(experience).toMatchObject({ situation: 'Deploy the shop', slips: 2, failed: [{ tried: COMMANDS[0] }, { tried: COMMANDS[1] }], worked: `- ${COMMANDS[2]}` });
}

const sessionOf = (h: string): string => JSON.parse(readFileSync(join(h, 'sessions', readdirSync(join(h, 'sessions'))[0]), 'utf8')).session;

test.skipIf(!CLAUDE)('Claude Code', async () => {
  const env = { CLAUDE_CONFIG_DIR: join(dir, 'claude'), ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'sk-ant-none', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  const setup = (remove = false) => setupPlan('claude-code', { self, home, remove, user: dir, env: { ...clean(), ...env, PATH: `${dirname(CLAUDE!)}${delimiter}${process.env.PATH}` } }).run();
  await setup();
  expect(await run(CLAUDE!, ['plugin', 'validate', join(home, 'claude-code')], env)).toMatch(/passed/i);
  await setup(); // again, as after an update
  expect(await run(CLAUDE!, ['-p', 'Deploy the shop', '--allowedTools', 'Bash,PowerShell'], env)).toContain('Done.');
  // The memory tools are there, too: in full, or by name until the model looks for them.
  expect(JSON.stringify(model.asked[0])).toMatch(/mcp__plugin_hypersynapse_memory__recall/);
  await expectRemembered('claude-code');
  await setup(true);
  expect(await run(CLAUDE!, ['plugin', 'list'], env)).not.toContain('hypersynapse');
  expect(existsSync(join(home, 'claude-code'))).toBe(false);
}, 180_000);

test.skipIf(!OPENCODE)('opencode', async () => {
  const env = { XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data'), XDG_STATE_HOME: join(dir, 'state'), XDG_CACHE_HOME: join(dir, 'cache') };
  write(join(dir, 'config', 'opencode', 'opencode.json'), JSON.stringify({
    model: 'fake/m',
    provider: { fake: { npm: '@ai-sdk/openai-compatible', name: 'Fake', options: { baseURL: `${model.url}/v1`, apiKey: 'none' }, models: { m: { name: 'M', limit: { context: 100_000 }, capabilities: { tools: true, input: ['text'], output: ['text'] } } } } }
  }));
  await setupPlan('opencode', { self, home, user: dir, env }).run();
  expect(await run(OPENCODE!, ['run', '--standalone', '--auto', '-m', 'fake/m', 'Deploy the shop'], env)).toContain('Done.');
  expect(JSON.stringify(model.asked.at(-1))).toMatch(/hypersynapse/);
  // It never says that a session is over: the next request does, or time.
  await hub.task.end({ session: sessionOf(home), client: 'opencode', folder: shop });
  await expectRemembered('opencode');
}, 120_000);
