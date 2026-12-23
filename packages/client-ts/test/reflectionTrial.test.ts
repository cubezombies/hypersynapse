import { test, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { freshDir } from '../../service/test/helpers.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
let server: Server;
let asked: any[];
let reply: (prompt: string, n: number) => string;

beforeEach(async () => {
  asked = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const p = JSON.parse(body);
      asked.push({ url: req.url, ...p });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: reply(p.messages[0].content, asked.length) } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterEach(() => { server.closeAllConnections(); server.close(); });

const local = () => `http://127.0.0.1:${(server.address() as any).port}/v1`;
function run(...args: string[]): Promise<{ code: number | null; text: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts', 'reflection-trial.mjs'), '--source', ...args], { cwd: ROOT, windowsHide: true });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', (d) => { text += d; });
    child.on('close', (code) => done({ code, text }));
  });
}

test('twenty tasks from a demo vault, each in the report with its reply and what became of it', async () => {
  const out = join(freshDir('trial'), 'run');
  reply = (prompt, n) => {
    const ids = [...prompt.matchAll(/<memory id="([^"]+)"/g)].map((m) => m[1]);
    if (n === 1) return 'I would rather not say.';
    if (prompt.includes('"type":"lesson"')) return `Let me think.\n\`\`\`json\n${JSON.stringify({ type: 'lesson', title: `Lesson number ${n}`, body: 'What to do.', sources: ids.slice(0, 2), reason: `Because of ${n}` })}\n\`\`\``;
    return '{"type":"nothing"}';
  };
  const { code, text } = await run('--url', local(), '--model', 'fake', '--out', out);
  expect(text).toContain('report.md');
  expect(code).toBe(0);
  expect(asked).toHaveLength(20);
  expect(asked[0]).toMatchObject({ url: '/v1/chat/completions', model: 'fake' });
  expect(asked[0].tools).toBeUndefined();
  const report = readFileSync(join(out, 'report.md'), 'utf8');
  expect(report.match(/^\| \d+ \|/gm)).toHaveLength(20);
  expect(report).toContain('I would rather not say.');
  expect(report).toContain('Lesson number');
  for (const finder of ['repeated_trouble', 'worked_before', 'used_together', 'unlikely_pair', 'close_call']) expect(report).toContain(finder);
}, 60_000);

test('an address that is not this computer is refused, and nothing is made', async () => {
  const out = join(freshDir('trial'), 'run');
  for (const url of ['https://api.example.com/v1', 'http://127.0.0.1.example.com/v1', 'http://localhost@example.com/v1', 'file:///c:/x', 'nonsense']) {
    const { code, text } = await run('--url', url, '--model', 'm', '--out', out);
    expect([url, code]).toEqual([url, 2]);
    expect(text).toMatch(/--allow-remote|not a web address/);
  }
  expect(existsSync(out)).toBe(false);
}, 60_000);

test('a folder that already holds a vault is left alone', async () => {
  const out = freshDir('trial');
  writeFileSync(join(out, 'vault.db'), 'mine');
  reply = () => '{"type":"nothing"}';
  const { code } = await run('--url', local(), '--model', 'm', '--out', out);
  expect(code).toBe(2);
  expect(asked).toEqual([]);
  expect(readFileSync(join(out, 'vault.db'), 'utf8')).toBe('mine');
}, 60_000);

test('a model that does not answer ends the run with what there is so far', async () => {
  const out = join(freshDir('trial'), 'run');
  reply = (_, n) => { if (n > 1) throw new Error('stop'); return '{"type":"nothing"}'; };
  server.removeAllListeners('request');
  let n = 0;
  server.on('request', (_req, res) => { n += 1; res.writeHead(n === 1 ? 200 : 500, { 'content-type': 'application/json' }).end(n === 1 ? '{"choices":[{"message":{"content":"{\\"type\\":\\"nothing\\"}"}}]}' : 'out of memory'); });
  const { code, text } = await run('--url', local(), '--model', 'm', '--out', out);
  expect(code).toBe(1);
  expect(text).toContain('500');
  expect(readFileSync(join(out, 'report.md'), 'utf8').match(/^\| \d+ \|/gm)).toHaveLength(2);
}, 60_000);
