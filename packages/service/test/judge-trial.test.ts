import { test, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const SETS = JSON.parse(readFileSync(join(ROOT, 'scripts', 'judge-tasks.json'), 'utf8'));
type Kind = { name: string; near?: string; lesson: { title: string; body: string }; tasks: string[] };
let server: Server;
let prompts: string[];
let judge: (prompt: string) => unknown;

beforeEach(async () => {
  prompts = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const prompt = JSON.parse(body).messages[0].content;
      prompts.push(prompt);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(judge(prompt)) } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterEach(() => { server.closeAllConnections(); server.close(); });

const local = () => `http://127.0.0.1:${(server.address() as any).port}/v1`;
function run(...args: string[]): Promise<{ code: number | null; text: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(ROOT, 'scripts', 'judge-trial.mjs'), ...args], { cwd: ROOT, windowsHide: true });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', (d) => { text += d; });
    child.on('close', (code) => done({ code, text }));
  });
}
const notes = (prompt: string) => [...prompt.matchAll(/<memory id="([^"]+)"[^>]*>\n([^\n]*)/g)].map((m) => ({ id: m[1], title: m[2] }));
const kindOf = (title: string) => [...SETS.tune, ...SETS.final].find((k: Kind) => k.lesson?.title === title || k.tasks.includes(title))?.name;
const matches = (ids: string[]) => (ids.length ? { type: 'matches', ids } : { type: 'nothing' });
const perfect = (prompt: string) => {
  const [subject, ...choices] = notes(prompt);
  return matches(choices.filter((c) => kindOf(c.title) === kindOf(subject.title) && kindOf(c.title) !== 'none').map((c) => c.id));
};

test('both sets hold six kinds of six tasks, two pairs that are near each other, and twelve tasks of no kind', () => {
  for (const set of ['tune', 'final']) {
    const kinds: Kind[] = SETS[set].filter((k: Kind) => k.name !== 'none');
    expect(kinds).toHaveLength(6);
    for (const k of kinds) expect(k.tasks).toHaveLength(6);
    const near = kinds.filter((k) => k.near);
    expect(near).toHaveLength(4);
    for (const k of near) expect(kinds.find((x) => x.name === k.near)?.near).toBe(k.name);
    expect(SETS[set].find((k: Kind) => k.name === 'none').tasks).toHaveLength(12);
  }
  const all = [...SETS.tune, ...SETS.final].flatMap((k: Kind) => k.tasks);
  expect(new Set(all).size).toBe(all.length);
});

test('a perfect judge passes, asked both ways round', async () => {
  judge = perfect;
  const { code, text } = await run('--url', local(), '--model', 'fake', '--set', 'tune');
  expect(text).toMatch(/right +100 %/);
  expect(text).toMatch(/found +100 %/);
  expect(code).toBe(0);
  const lessons = new Set(SETS.tune.filter((k: Kind) => k.lesson).map((k: Kind) => k.lesson.title));
  const askedAboutLesson = prompts.filter((p) => lessons.has(notes(p)[0].title)).length;
  expect(askedAboutLesson).toBeGreaterThan(0);
  expect(askedAboutLesson).toBeLessThan(prompts.length);
  for (const p of prompts) expect(notes(p).length).toBeLessThanOrEqual(21);
}, 60_000);

test('a judge that says all of them fails on right, and its mistakes are listed', async () => {
  judge = (p) => matches(notes(p).slice(1).map((n) => n.id));
  const { code, text } = await run('--url', local(), '--model', 'fake', '--set', 'final');
  expect(code).toBe(1);
  expect(text).toMatch(/right +\d+ % +\(at least 90 %\) +no/);
  expect(text).toMatch(/found +100 % +\(at least 70 %\) +yes/);
  expect(text).toMatch(/wrongly matched/);
}, 60_000);

test('a judge that says nothing fails on found', async () => {
  judge = () => ({ type: 'nothing' });
  const { code, text } = await run('--url', local(), '--model', 'fake', '--set', 'tune');
  expect(code).toBe(1);
  expect(text).toMatch(/found +0 % +\(at least 70 %\) +no/);
  expect(text).toMatch(/missed/);
}, 60_000);

test('an address that is not this computer, and a set that is not there, are refused', async () => {
  const [far, set] = await Promise.all([run('--url', 'http://example.com/v1', '--model', 'x', '--set', 'tune'), run('--url', local(), '--model', 'x', '--set', 'other')]);
  expect(far).toMatchObject({ code: 2, text: expect.stringContaining('--allow-remote') });
  expect(set.code).toBe(2);
  expect(prompts).toEqual([]);
}, 60_000);
