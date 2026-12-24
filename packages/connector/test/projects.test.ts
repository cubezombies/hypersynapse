import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { startHub, type Hub } from '../src/hub.js';
import { connectHub, type HubClient } from '../src/hubClient.js';
import { projectList, rootOf } from '../src/projects.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const service = { command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')] };
let dir: string;
let home: string;
let hub: Hub | null;
let c: HubClient;
const folder = (...path: string[]) => { const f = join(dir, ...path); mkdirSync(f, { recursive: true }); return f; };
/** A project of its own: these folders lie in this repository, which would otherwise be the project of them all. */
const repo = (name: string) => { folder(name, '.git'); return folder(name); };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });
const start = async (extra = {}) => { hub = await startHub({ home, ...service, ...extra }); c = await connectHub({ home, launch: () => {} }); };
const stop = async () => { c?.close(); await hub?.close(); };
const note = (title: string) => ({ kind: 'knowledge' as const, title, body: `about the deploy port of ${title}`, origin: 'model' as const, trust: 'untrusted' as const });

beforeEach(() => {
  dir = join(ROOT, 'tmp', `projects-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  home = folder('home');
  hub = null;
});
afterEach(async () => {
  await stop();
  for (let left = 60; ; left -= 1) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
});

test('what one project remembers, no other project finds', async () => {
  await start();
  const [a, b] = [await c.project(repo('shop')), await c.project(repo('blog'))];
  await c.of(a.id).call('memory.write', note('Shop'));
  await c.of(b.id).call('memory.write', note('Blog'));
  await c.of('everywhere').call('memory.write', note('Everywhere'));
  const found = async (id: string) => (await c.of(id).call('recall', { query: 'deploy port' })).memories.map((m) => m.title);
  expect(await found(a.id)).toEqual(['Shop']);
  expect(await found(b.id)).toEqual(['Blog']);
  expect(await found('everywhere')).toEqual(['Everywhere']);
}, 40_000);

test('a repository is one project from any folder in it, and from its worktrees', () => {
  const main = folder('repo');
  git(main, 'init', '-q');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(main, 'worktree', 'add', '-q', join(dir, 'beside'));
  const deep = folder('repo', 'src', 'deep');
  expect(rootOf(deep)).toBe(rootOf(main));
  expect(rootOf(join(dir, 'beside'))).toBe(rootOf(main));
  const inner = folder('repo', 'vendor', 'other');
  git(inner, 'init', '-q');
  expect(rootOf(inner)).not.toBe(rootOf(main));
});

test('outside git, a folder belongs to the nearest project already known above it', () => {
  // tmp/ lies in this repository, so the folder has to say that git ends here.
  const list = projectList(home, { gitRoot: () => null });
  const top = list.of(folder('notes'));
  expect(list.of(folder('notes', 'today')).id).toBe(top.id);
  expect(list.of(folder('letters')).id).not.toBe(top.id);
});

test('the home folder and the top of a drive never swallow the folders below them', () => {
  const list = projectList(home, { gitRoot: () => null });
  const [mine, drive] = [list.of(homedir()), list.of(parse(dir).root)];
  const other = list.of(folder('letters'));
  expect(new Set([mine.id, drive.id, other.id]).size).toBe(3);
});

test('upper and lower case, a slash at the end and dots name the same folder', () => {
  const list = projectList(home, { gitRoot: () => null });
  const f = folder('Shop');
  const id = list.of(f).id;
  expect(list.of(`${f}/`).id).toBe(id);
  expect(list.of(join(f, 'x', '..')).id).toBe(id);
  if (process.platform === 'win32') expect(list.of(f.toUpperCase()).id).toBe(id);
});

test('a project can be named and left out: then nothing is read or written', async () => {
  await start();
  const { id } = await c.project(repo('secret'));
  await c.of(id).call('memory.write', note('Before'));
  await c.setProject({ id, name: 'Quiet', excluded: true });
  expect(await c.project(repo('secret'))).toMatchObject({ id, name: 'Quiet', excluded: true });
  await expect(c.of(id).call('recall', { query: 'port' })).rejects.toMatchObject({ data: { reason: 'excluded' } });
  await expect(c.of(id).call('memory.write', note('After'))).rejects.toMatchObject({ data: { reason: 'excluded' } });
  await stop();
  await start();
  expect((await c.projects()).map((p) => [p.name, p.excluded])).toEqual([['Quiet', true]]);
  await c.setProject({ id, excluded: false });
  expect((await c.of(id).call('memory.list', {})).items.map((m) => m.title)).toEqual(['Before']);
}, 40_000);

test('only known vaults can be named, and none by a path', async () => {
  await start();
  for (const bad of ['../../etc', '0123456789abcdef', '', 'everywhere.db', '__proto__']) {
    await expect(c.of(bad).call('memory.list', {})).rejects.toMatchObject({ data: { reason: 'unknown project' } });
  }
  expect(readdirSync(home).filter((f) => f.endsWith('.db'))).toEqual([]);
});

test('a project nobody uses is closed, and opens again with everything in it', async () => {
  await start({ vaultIdleMs: 300 });
  const { id } = await c.project(repo('shop'));
  await c.of(id).call('memory.write', note('Kept'));
  const lock = join(home, 'projects', `${id}.db.lock`);
  expect(existsSync(lock)).toBe(true);
  for (let i = 0; i < 100 && existsSync(lock); i += 1) await new Promise((r) => setTimeout(r, 50));
  expect(existsSync(lock)).toBe(false);
  expect((await c.of(id).call('memory.list', {})).items).toHaveLength(1);
}, 30_000);

test('more projects than may be open at once take turns', async () => {
  await start({ mostOpen: 2 });
  const ids = [];
  for (const n of ['a', 'b', 'c', 'd']) ids.push((await c.project(repo(n))).id);
  await Promise.all(ids.map((id, i) => c.of(id).call('memory.write', note(`P${i}`))));
  const titles = await Promise.all(ids.map(async (id) => (await c.of(id).call('memory.list', {})).items.map((m) => m.title)));
  expect(titles).toEqual([['P0'], ['P1'], ['P2'], ['P3']]);
}, 60_000);

test('a damaged list of projects is put aside, and a folder finds its memories again', async () => {
  await start();
  const { id } = await c.project(repo('shop'));
  await c.of(id).call('memory.write', note('Kept'));
  await stop();
  writeFileSync(join(home, 'projects.json'), '{"projects": {');
  await start();
  expect((await c.project(repo('shop'))).id).toBe(id);
  expect((await c.of(id).call('memory.list', {})).items).toHaveLength(1);
  expect(readdirSync(home).some((f) => f.startsWith('projects.json.damaged-'))).toBe(true);
}, 40_000);
