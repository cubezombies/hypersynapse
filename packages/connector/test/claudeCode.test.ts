import { execFile } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { claudeCodeFiles } from '../src/claudeCode.js';
import { connectHub } from '../src/hubClient.js';
import { launchHub } from '../src/commands.js';

// With the real Claude Code, its own empty settings and a scripted model: HYPERSYNAPSE_TEST_CLAUDE=<its program>.
const CLAUDE = process.env.HYPERSYNAPSE_TEST_CLAUDE;
const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const self = { command: process.execPath, args: ['--import', `file:///${join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs').replaceAll('\\', '/')}`, join(ROOT, 'packages', 'service', 'src', 'program.ts')], version: '0.0.1' };
let dir: string;
let api: Server;
let asked: any[];

const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
/** A model that first uses the given commands, one by one, and then says that it is done. */
const script = (commands: string[]) => createServer((req, res) => {
  let body = '';
  // No model answers at once, and what the tool does aside needs that moment.
  req.on('data', (d) => { body += d; }).on('end', () => setTimeout(() => {
    if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}'); return; }
    const ask = JSON.parse(body);
    const shell = ask.tools?.find((t: any) => t.name === 'Bash' || t.name === 'PowerShell')?.name;
    if (shell) asked.push(ask);
    const done = ask.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((c: any) => c.type === 'tool_result').length;
    const command = shell ? commands[done] : undefined;
    const block = command ? { type: 'tool_use', id: `toolu_${done}`, name: shell, input: {} } : { type: 'text', text: '' };
    const delta = command ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'try' }) } : { type: 'text_delta', text: 'Done.' };
    const message = { id: `msg_${done}`, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!ask.stream) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const e of [
      { type: 'message_start', message }, { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' }
    ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  }, 1000));
});

beforeEach(() => { dir = join(ROOT, 'tmp', `cc-${process.pid}-${Date.now()}`); asked = []; mkdirSync(join(dir, 'shop', '.git'), { recursive: true }); });
afterEach(async () => {
  api?.close();
  for (let left = 300; ; left -= 1) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
});

test.skipIf(!CLAUDE)('Claude Code gives the memories to its model and reports what went wrong', async () => {
  api = script(['no_such_program | sort', 'exit 3', 'echo fine']);
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  const [home, market] = [join(dir, 'home'), join(dir, 'home', 'claude-code')];
  for (const [path, text] of Object.entries(claudeCodeFiles(self, home))) write(join(market, path), text);
  // Nothing of the person who runs the tests: no account, no settings, no plugins.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|HYPERSYNAPSE)/i.test(k)));
  const env = { ...clean, CLAUDE_CONFIG_DIR: join(dir, 'claude'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, ANTHROPIC_API_KEY: 'sk-ant-none', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', HYPERSYNAPSE_HUB_IDLE_MS: '2000' };
  const claude = (...args: string[]) => new Promise<string>((done, fail) => {
    const child = execFile(CLAUDE!, args, { cwd: join(dir, 'shop'), env, timeout: 90_000, windowsHide: true }, (error, out, err) => (error ? fail(new Error(`${error.message}\n${out}\n${err}`)) : done(out + err)));
    child.stdin?.end();
  });
  expect(await claude('plugin', 'validate', market)).toMatch(/passed/i);
  await claude('plugin', 'marketplace', 'add', market);
  await claude('plugin', 'install', 'hypersynapse@hypersynapse');

  process.env.HYPERSYNAPSE_HUB_IDLE_MS = '2000';
  const hub = await connectHub({ home, launch: () => launchHub(self, home) });
  const { id } = await hub.project(join(dir, 'shop'));
  await hub.of(id).call('memory.write', { kind: 'lesson', title: 'Cloud shop deploys', body: 'Deploy the shop with the blue script.', origin: 'user', trust: 'trusted' });

  const said = await claude('-p', 'Deploy the shop', '--allowedTools', 'Bash,PowerShell', '--debug-file', join(dir, 'debug.log'));
  expect(said).toContain('Done.');
  expect(JSON.stringify(asked[0].messages)).toContain('blue script');
  // Its tools are there, too: in full, or by name until the model looks for them.
  expect(JSON.stringify(asked[0])).toMatch(/mcp__plugin_hypersynapse_memory__recall/);

  const episodes = async () => (await hub.of(id).call('memory.list', { kinds: ['episode'] })).items;
  await expect.poll(async () => (await episodes()).length, { timeout: 15_000 }).toBe(1);
  const { experience } = await hub.of(id).call('memory.get', { id: (await episodes())[0].id });
  hub.close();
  expect(experience).toMatchObject({ situation: 'Deploy the shop', slips: 2, failed: [{ tried: 'no_such_program | sort' }, { tried: 'exit 3' }], worked: '- echo fine' });
}, 180_000);
