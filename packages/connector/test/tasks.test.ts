import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ParamsOf } from '@hypersynapse/protocol';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { projectList, rootOf } from '../src/projects.js';
import { slipOf, taskLog, type Given, type TaskLogOptions, type ToolResult } from '../src/tasks.js';

const run = (command: string, output = '', failed = false): ToolResult => ({ tool: 'Bash', command, output, failed });

describe('what is a slip', () => {
  test.each<[string, ToolResult]>([
    ['a command that ends with an error', run('npm run build', 'Exit code 1\nerror TS2304: Cannot find name', true)],
    ['a program that is not there', run('foo --version', 'Exit code 127\nfoo: command not found', true)],
    ['one that is hidden by a pipe', run('foo | tail -5', 'bash: line 1: foo: command not found')],
    ['a Python error behind a pipe', run('python x.py 2>&1 | tail', 'Traceback (most recent call last):\n  File "x.py"')],
    ['PowerShell does not know the command', run('foo; Get-Date', "foo : The term 'foo' is not recognized as the name of a cmdlet")],
    ['git refuses', run('git push 2>&1 | tail -1', 'fatal: not a git repository')],
    ['an edit that did not fit', { tool: 'Edit', output: 'String to replace not found in file', failed: true }],
    ['a build after a question', run('test -d dist && npm run build', 'Exit code 1\nerror TS2304: Cannot find name', true)],
    ['a test program that could not start', run('npx vitest run', "Exit code 1\nError: Cannot find module 'vitest'", true)]
  ])('%s', (_name, r) => expect(slipOf(r)).toBeTruthy());

  test.each<[string, ToolResult]>([
    ['a command that works', run('npm run build', 'built in 2 s')],
    ['a test that fails, as it should before the code is written', run('npx vitest run a.test.ts', 'Exit code 1\n FAIL  a.test.ts\n Tests  1 failed (1)', true)],
    ['pytest with failures', run('python -m pytest -q', 'Exit code 1\nE   assert 1 == 2\nTraceback (most recent call last):\n1 failed, 3 passed', true)],
    ['a search without a hit', run('grep -rn foo src', 'Exit code 1', true)],
    ['a search without a hit, further on', run('cd src && rg foo', 'Exit code 1', true)],
    ['a comparison that finds a difference', run('git diff --exit-code', 'Exit code 1\ndiff --git', true)],
    ['an error text in a file that is read', run('cat log.txt', 'Traceback (most recent call last):')],
    ['an error text that is searched for', run('grep -rn "command not found" .', 'x.ts:3: foo: command not found')],
    ['an error text in the middle of a line', run('node report.mjs | tail', 'checked: "command not found" is explained')],
    ['a search behind a pipe', run('git status | grep foo', 'Exit code 1', true)],
    ['a search in PowerShell', run('Get-Process | Select-String foo', 'Exit code 1', true)],
    ['a question that decides about the next command', run('grep -q x f && echo yes', 'Exit code 1', true)],
    ['a question about a file', run('[ -f x ] && cat x', 'Exit code 1', true)],
    ['a search with a time limit', run('timeout 5 grep -r foo .', 'Exit code 1', true)],
    ['git with options of its own', run('git --no-pager -C /x diff --quiet', 'Exit code 1', true)],
    ['a program that says error and is content', run('node report.mjs', 'error: 0 found\nwarnings: 3')],
    ['the user stopped it', { ...run('sleep 100', '', true), interrupted: true }],
    ['the user did not allow it', { ...run('rm x', 'denied', true), denied: true }]
  ])('not: %s', (_name, r) => expect(slipOf(r)).toBeNull());
});

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
type Recorded = Omit<ParamsOf<'memory.writeExperience'>, 'recallIds'>;
let home: string;
let written: Array<{ folder: string; record: Recorded; recalls: Given[] }>;
let now: number;
const log = (more: Partial<TaskLogOptions> = {}) => taskLog({ home, now: () => now, write: async (folder, record, recalls) => { written.push({ folder, record, recalls }); }, ...more });
const at = { session: 's1', client: 'claude-code', folder: '/shop' };

beforeEach(() => {
  home = join(ROOT, 'tmp', `tasks-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  [written, now] = [[], Date.parse('2026-12-23T10:00:00Z')];
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

test('a request with work is recorded with its slips when the next one comes', async () => {
  const l = log();
  l.request({ ...at, text: 'Build the installer' }).given([{ vault: 'v', recallId: 'r1' }]);
  await l.result({ ...at, ...run('npm run dist', 'Exit code 1\nENOSPC', true) });
  await l.result({ ...at, ...run('npm run dist', 'done') });
  expect(written).toEqual([]);
  await l.request({ ...at, text: 'Install it' }).done;
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({ folder: '/shop', recalls: [{ vault: 'v', recallId: 'r1' }], record: { situation: 'Build the installer', outcome: 'success', slips: 1, worked: '- npm run dist', failed: [{ tried: 'npm run dist', why: 'Exit code 1\nENOSPC' }] } });
});

test('a request that was only talk is not recorded', async () => {
  const l = log();
  await l.request({ ...at, text: 'What does this do?' }).done;
  await l.end(at);
  expect(written).toEqual([]);
});

test('stopped by the user is no success', async () => {
  const l = log();
  await l.request({ ...at, text: 'Refactor' }).done;
  await l.result({ ...at, ...run('ls', 'a') });
  await l.stopped(at);
  await l.end(at);
  await l.request({ ...at, text: 'Again' }).done;
  await l.result({ ...at, ...run('sleep 100', '', true), interrupted: true });
  await l.end(at);
  expect(written.map((w) => [w.record.outcome, w.record.slips])).toEqual([['partial', 0], ['partial', 0]]);
});

test('stopped and then carried on counts like any other', async () => {
  const l = log();
  await l.request({ ...at, text: 'Refactor' }).done;
  await l.stopped(at);
  await l.result({ ...at, ...run('ls', 'a') });
  await l.end(at);
  expect(written[0].record.outcome).toBe('success');
});

test('two windows do not mix', async () => {
  const l = log();
  const other = { session: 's2', client: 'opencode', folder: '/blog' };
  await l.request({ ...at, text: 'One' }).done;
  await l.request({ ...other, text: 'Two' }).done;
  await l.result({ ...other, ...run('x', '', true) });
  await l.result({ ...at, ...run('y') });
  await l.end(at);
  await l.end(other);
  expect(written.map((w) => [w.folder, w.record.situation, w.record.failed?.length ?? 0])).toEqual([['/shop', 'One', 0], ['/blog', 'Two', 1]]);
});

test('a killed hub forgets nothing: the next one goes on', async () => {
  const first = log();
  await first.request({ ...at, text: 'Long work' }).done;
  await first.result({ ...at, ...run('x', 'boom', true) });
  const second = log();
  await second.result({ ...at, ...run('y') });
  await second.end(at);
  expect(written[0].record).toMatchObject({ situation: 'Long work', failed: [{ tried: 'x' }] });
  expect(readdirSync(join(home, 'sessions'))).toEqual([]);
});

test('work that nobody continued is recorded after a pause', async () => {
  const l = log();
  await l.request({ ...at, text: 'Left alone' }).done;
  await l.result({ ...at, ...run('x') });
  now += 11 * 3600_000; // a long build, or a question left open over lunch
  await l.sweep();
  expect(written).toEqual([]);
  now += 2 * 3600_000;
  await l.sweep();
  expect(written).toHaveLength(1);
});

test('the same tool result reported twice counts once', async () => {
  const l = log();
  await l.request({ ...at, text: 'Once' }).done;
  for (let i = 0; i < 2; i += 1) await l.result({ ...at, id: 'toolu_1', ...run('x', 'boom', true) });
  await l.end(at);
  expect(written[0].record.failed).toHaveLength(1);
});

test('passwords never reach the disk, long texts are cut, and many slips are counted in full', async () => {
  const l = log();
  await l.request({ ...at, text: `Log in with password: hunter2hunter2 ${'x'.repeat(9000)}` }).done;
  for (let i = 0; i < 14; i += 1) await l.result({ ...at, ...run(`curl -H "token" ${i} password=abcdefgh1234`, 'y'.repeat(5000), true) });
  const { readFileSync } = await import('node:fs');
  const file = join(home, 'sessions', readdirSync(join(home, 'sessions'))[0]);
  expect(readFileSync(file, 'utf8')).not.toMatch(/hunter2|abcdefgh1234/);
  await l.end(at);
  const { record } = written[0];
  expect(JSON.stringify(record)).not.toMatch(/hunter2|abcdefgh1234/);
  expect(record.failed).toHaveLength(10);
  expect(record.slips).toBe(14);
  expect(record.situation.length).toBeLessThanOrEqual(2000);
});

test('a damaged file of a session is dropped', async () => {
  const l = log();
  await l.request({ ...at, text: 'One' }).done;
  const file = join(home, 'sessions', readdirSync(join(home, 'sessions'))[0]);
  writeFileSync(file, '{');
  const next = log();
  await next.request({ ...at, text: 'Two' }).done;
  await next.result({ ...at, ...run('x') });
  await next.end(at);
  expect(written.map((w) => w.record.situation)).toEqual(['Two']);
});

test('a window opened outside of any repository belongs to the one it works in, also for the next request', async () => {
  const [shop, blog] = ['shop', 'blog'].map((n) => join(home, 'code', n));
  for (const p of [shop, blog]) mkdirSync(join(p, '.git'), { recursive: true });
  const outside = { ...at, folder: resolve(ROOT, '..', '..') }; // in no repository
  const l = log();
  await l.request({ ...outside, text: 'Fix the shop' }).done;
  expect(l.folder(outside)).toBe(outside.folder);
  await l.result({ ...outside, tool: 'Edit', file: join(blog, 'a.ts'), output: '', failed: false });
  await l.result({ ...outside, tool: 'Edit', file: join(shop, 'src', 'a.ts'), output: '', failed: false });
  await l.result({ ...outside, ...run(`cd "${shop}" && npm test`) });
  await l.request({ ...outside, text: 'Go on' }).done;
  expect(written[0].folder).toBe(rootOf(shop));
  expect(l.folder(outside)).toBe(rootOf(shop));
});

test('nothing is kept of a project that is left out', async () => {
  const secret = join(home, 'code', 'secret');
  mkdirSync(join(secret, '.git'), { recursive: true });
  const l = log({ allowed: (folder) => !folder.startsWith(rootOf(secret)!) });
  await l.request({ ...at, folder: secret, text: 'Private' }).done;
  await l.result({ ...at, folder: secret, ...run('x', 'boom', true) });
  await l.end({ ...at, folder: secret });
  await l.request({ ...at, session: 's3', text: 'Open' }).done;
  await l.result({ ...at, session: 's3', tool: 'Edit', file: join(secret, 'a.ts'), output: 'boom', failed: true });
  expect(readdirSync(join(home, 'sessions'))).toHaveLength(1);
  await l.result({ ...at, session: 's3', ...run('ls', 'a') });
  await l.end({ ...at, session: 's3' });
  expect(written.map((w) => [w.folder, w.record.situation, w.record.slips])).toEqual([['/shop', 'Open', 0]]);
});

test('a command that reaches into a project that is left out is not kept, however it gets there', async () => {
  const [shop, secret, plain] = ['shop', 'secret', 'plain secret'].map((n) => join(home, 'code', n));
  for (const p of [shop, secret]) mkdirSync(join(p, '.git'), { recursive: true });
  mkdirSync(plain, { recursive: true });
  const projects = projectList(join(home, 'p'), { gitRoot: (f) => { const r = rootOf(f); return r?.includes(basename(home)) ? r : null; } }); // this test itself lies in a repository
  for (const p of [secret, plain]) projects.change({ id: projects.of(p).id, excluded: true });
  const l = log({ allowed: (folder) => !projects.excluded(folder), leftOut: projects.leftOut });
  const here = { ...at, folder: shop };
  await l.request({ ...here, text: 'Go' }).done;
  for (const [command, cwd] of [
    ['npm run build', secret], ['cd ../secret && npm run build'], ['(cd ../secret; make)'], [`cd "${plain}" && make`], [`make -C "${plain}"`], ['make -C ../secret'],
    ['cat ../secret/notes.txt'], ['cd .. && make --directory=secret'], ['cd ..; cat secret/x']
  ]) await l.result({ ...here, cwd, ...run(command, 'Exit code 1\nboom', true) });
  await l.result({ ...here, tool: 'Grep', file: secret, output: 'boom', failed: true });
  expect(JSON.stringify(l.folder(here))).toContain('shop');
  await l.result({ ...here, cwd: shop, ...run('cat ../other/x secretary', 'Exit code 1\nmine', true) });
  await l.end(here);
  expect(written[0].record.failed).toEqual([{ tried: 'cat ../other/x secretary', why: 'Exit code 1\nmine' }]);
});

test('two windows in one folder that work in different projects: neither is guessed', async () => {
  const [shop, mill] = ['shop', 'mill'].map((n) => join(home, 'code', n));
  for (const p of [shop, mill]) mkdirSync(join(p, '.git'), { recursive: true });
  const parent = resolve(ROOT, '..', '..');
  const l = log();
  const [a, b] = ['a', 'b'].map((session) => ({ ...at, session, folder: parent }));
  await l.request({ ...a, text: 'One' }).done;
  await l.result({ ...a, tool: 'Edit', file: join(shop, 'x'), output: '', failed: false });
  expect(l.follow(parent)).toBe(rootOf(shop));
  await l.request({ ...b, text: 'Two' }).done;
  await l.result({ ...b, cwd: mill, ...run('ls') });
  expect(l.follow(parent)).toBe(parent);
});

test('what was found for a request is added when it is there; work that came before it is not lost', async () => {
  const l = log();
  const { given } = l.request({ ...at, text: 'One' });
  expect(await l.result({ ...at, ...run('x', 'boom', true) })).toBe('');
  given([{ vault: 'v', recallId: 'r' }], 'M');
  expect(await l.result({ ...at, ...run('y') })).toBe('M');
  await l.request({ ...at, text: 'Two' }).done;
  given([{ vault: 'v', recallId: 'late' }], 'late');
  expect(await l.result({ ...at, ...run('y') })).toBe('');
  expect(written[0]).toMatchObject({ recalls: [{ recallId: 'r' }], record: { slips: 1 } });
});

test('what could not be recorded is tried again, by the next hub too', async () => {
  let works = false;
  const write: TaskLogOptions['write'] = async (folder, record, recalls) => { if (!works) throw new Error('no vault'); written.push({ folder, record, recalls }); };
  const first = log({ write });
  await first.request({ ...at, text: 'One' }).done;
  await first.result({ ...at, ...run('x') });
  await first.end(at);
  works = true;
  await log({ write }).sweep();
  expect(written).toHaveLength(1);
  expect(readdirSync(join(home, 'sessions'))).toEqual([]);
});

test('memories that had to wait are handed out once, also by the next hub', async () => {
  log().request({ ...at, text: 'One' }).given([], 'M');
  const next = log();
  expect(await next.result({ ...at, ...run('x') })).toBe('M');
  expect(await next.result({ ...at, ...run('y') })).toBe('');
});

test('looking something up in the memory is no work', async () => {
  const l = log();
  await l.request({ ...at, text: 'What do you remember?' }).done;
  await l.result({ ...at, tool: 'mcp__plugin_hypersynapse_memory__recall', output: 'no hub', failed: true });
  await l.end(at);
  expect(written).toEqual([]);
});
