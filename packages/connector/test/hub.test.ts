import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createVault } from '@hypersynapse/client';
import { LIMITS } from '@hypersynapse/protocol';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addressOf, homeFolder, tokenOf } from '../src/home.js';
import { startHub, type Hub } from '../src/hub.js';
import { connectHub, type HubClient } from '../src/hubClient.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const service = { command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')] };
let home: string;
let hubs: Hub[];
let clients: HubClient[];
let children: ChildProcess[];

beforeEach(() => {
  home = join(ROOT, 'tmp', `hub-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  [hubs, clients, children] = [[], [], []];
});
afterEach(async () => {
  for (const c of clients) c.close();
  await Promise.all(hubs.map((h) => h.close()));
  for (const c of children) c.kill('SIGKILL');
  // On Windows the service of a killed hub is killed with it, and lets go of its files a moment later.
  for (let left = 100; ; left -= 1) {
    try { rmSync(home, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
});

const hub = async (extra = {}) => { const h = await startHub({ home, ...service, ...extra }); if (h) hubs.push(h); return h; };
const whole = async (extra = {}) => { const c = await connectHub({ home, launch: () => { void hub(); }, ...extra }); clients.push(c); return c; };
/** A client that only uses the vault for everywhere. */
const client = async (extra = {}) => { const c = await whole(extra); return { ...c.of('everywhere'), close: c.close }; };
/** A hub in a process of its own, as in real use, so that it can be killed. */
const launchProcess = () => {
  const child = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'fixtures', 'hub.ts'), home], { stdio: 'ignore', windowsHide: true });
  children.push(child);
};

test('a call goes through the hub to the vault and back', async () => {
  const c = await client();
  await c.call('memory.write', { kind: 'knowledge', title: 'Port', body: 'The panel uses port 3000', origin: 'model', trust: 'untrusted' });
  const { memories } = await c.call('recall', { query: 'panel port' });
  expect(memories.map((m) => m.title)).toEqual(['Port']);
});

test('an error of the vault arrives as that error', async () => {
  const c = await client();
  await expect(c.call('memory.get', { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).rejects.toMatchObject({ code: 1003 });
});

test('ten windows that start together share one hub', async () => {
  let started = 0;
  const all = await Promise.all(Array.from({ length: 10 }, () => client({ launch: () => { void hub().then((h) => { if (h) started += 1; }); } })));
  await Promise.all(all.map((c, i) => c.call('memory.write', { kind: 'knowledge', title: `From window ${i}`, body: `text ${i}`, origin: 'model', trust: 'untrusted' })));
  expect((await all[0].call('memory.list', { limit: 50 })).items).toHaveLength(10);
  expect(started).toBe(1);
}, 40_000);

test('the vault cannot be closed or reopened by a client', async () => {
  const c = await client();
  await expect(c.call('shutdown', {})).rejects.toMatchObject({ code: -32601 });
  await c.call('memory.list', {});
});

/** What a stranger on the pipe gets back before it is cut off. */
const stranger = (lines: string[]) => new Promise<string>((done) => {
  let got = '';
  const s = connect(addressOf(home), () => { for (const l of lines) s.write(`${l}\n`); });
  s.on('data', (d) => { got += d; }).on('error', () => {}).on('close', () => done(got));
});

test('without the token nothing is answered', async () => {
  await hub();
  const ask = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'memory.list', params: {} });
  expect(await stranger([ask])).toBe('');
  const cheat = await stranger([JSON.stringify({ nonce: 'a'.repeat(32) }), JSON.stringify({ proof: 'b'.repeat(64) }), ask]);
  expect(cheat).not.toContain('items');
  expect(cheat).not.toContain(tokenOf(home));
});

test('a client does not talk to a program that only pretends to be the hub', async () => {
  await hub();
  const token = tokenOf(home);
  writeFileSync(join(home, 'hub.token'), 'c'.repeat(64));
  await expect(client({ launch: () => {}, waitMs: 1500 })).rejects.toThrow(/hub/);
  writeFileSync(join(home, 'hub.token'), token);
  await (await client()).call('memory.list', {});
});

test('ends when nobody has used it for a while, and not while somebody is there', async () => {
  const h = (await hub({ idleMs: 300 }))!;
  const c = await client();
  await new Promise((r) => setTimeout(r, 700));
  await c.call('memory.list', {});
  c.close();
  await h.closed;
}, 15_000);

test('a killed hub is replaced at the next call', async () => {
  const c = await client({ launch: launchProcess });
  await c.call('memory.write', { kind: 'knowledge', title: 'Kept', body: 'over the crash', origin: 'model', trust: 'untrusted' });
  children[0].kill('SIGKILL');
  await new Promise((r) => children[0].once('exit', r));
  const { items } = await c.call('memory.list', {});
  expect(items.map((m) => m.title)).toEqual(['Kept']);
}, 40_000);

test('a vault that the last hub is still closing is waited for', async () => {
  const before = await createVault({ ...service, vaultPath: join(home, 'everywhere.db'), appId: 'coding-tools' });
  const c = await client();
  const asked = c.call('memory.list', {});
  asked.catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
  await before.close();
  expect((await asked).items).toEqual([]);
}, 30_000);

test('a line that is too long ends that connection only', async () => {
  const c = await client();
  await expect(c.call('recall', { query: 'x'.repeat(LIMITS.lineMaxBytes + 1) })).rejects.toMatchObject({ code: 1008 });
  await c.call('memory.list', {});
});

test('no hub and none that starts is an error in time, not a wait without end', async () => {
  const at = Date.now();
  await expect(client({ launch: () => {}, waitMs: 600 })).rejects.toThrow(/hub/);
  expect(Date.now() - at).toBeLessThan(2500);
});

test('the token is made once, and each home has its own address', () => {
  const token = tokenOf(home);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(tokenOf(home)).toBe(token);
  expect(readFileSync(join(home, 'hub.token'), 'utf8')).toBe(token);
  expect(addressOf(home)).not.toBe(addressOf(`${home}2`));
  expect(homeFolder({ HYPERSYNAPSE_HOME: home })).toBe(home);
});

test('a request brings what fits, and is recorded in its project with its slips when the next one comes', async () => {
  const c = await whole();
  const folder = join(home, 'shop');
  mkdirSync(join(folder, '.git'), { recursive: true });
  const at = { session: 's', client: 'claude-code', folder };
  const { id } = await c.project(folder);
  const { memory: lesson } = await c.of(id).call('memory.write', { kind: 'lesson', title: 'Installer needs disk space', body: 'Free 5 GB before building the installer.', origin: 'user', trust: 'trusted' });
  await c.of('everywhere').call('memory.write', { kind: 'lesson', title: 'Installer names', body: 'An installer is named after its version.', origin: 'user', trust: 'trusted' });
  const given = await c.task.request({ ...at, text: 'Build the installer' });
  expect(given.text).toContain('Free 5 GB');
  expect(given.lessons).toBe(2);
  await c.task.result({ ...at, tool: 'Bash', command: 'npm run dist', output: 'Exit code 1\nENOSPC', failed: true });
  await c.task.result({ ...at, tool: 'Bash', command: 'npm run dist', output: 'done', failed: false });
  await c.task.request({ ...at, text: 'Thanks' });
  const episodes = async (vault: string) => (await c.of(vault).call('memory.list', { kinds: ['episode'] })).items;
  await expect.poll(() => episodes(id).then((e) => e.length)).toBe(1);
  const [episode] = await episodes(id);
  expect(episode).toMatchObject({ title: 'Build the installer', trust: 'untrusted' });
  expect((await c.of(id).call('memory.get', { id: episode.id })).experience).toMatchObject({ outcome: 'success', slips: 1, failed: [{ tried: 'npm run dist' }] });
  expect(await episodes('everywhere')).toEqual([]);
  // The vault knows that this task had the lesson.
  await c.of(id).call('vault.export', { path: join(home, 'out.json') });
  expect(JSON.parse(readFileSync(join(home, 'out.json'), 'utf8')).proof.given).toEqual([{ taskId: episode.id, whole: true, lessonIds: [lesson.id] }]);
});

test('a killed hub forgets no task under way', async () => {
  const c = await whole({ launch: launchProcess });
  const folder = join(home, 'shop');
  mkdirSync(join(folder, '.git'), { recursive: true });
  const at = { session: 's', client: 'claude-code', folder };
  await c.task.request({ ...at, text: 'Long work' });
  await c.task.result({ ...at, tool: 'Bash', command: 'x', output: 'boom', failed: true });
  children[0].kill('SIGKILL');
  await new Promise((r) => children[0].once('exit', r));
  await expect.poll(() => c.task.end(at).then(() => true, () => false), { timeout: 15_000 }).toBe(true);
  const { items } = await c.of((await c.project(folder)).id).call('memory.list', { kinds: ['episode'] });
  expect(items.map((m) => m.title)).toEqual(['Long work']);
}, 30_000);

test('nothing is given or kept for a project that is left out, and a window has to be named', async () => {
  const c = await whole();
  const folder = join(home, 'secret');
  mkdirSync(join(folder, '.git'), { recursive: true });
  await c.setProject({ id: (await c.project(folder)).id, excluded: true });
  const at = { session: 's', client: 'claude-code', folder };
  expect(await c.task.request({ ...at, text: 'Private' })).toEqual({ text: '', lessons: 0 });
  await c.task.result({ ...at, tool: 'Bash', command: 'x', output: '', failed: false });
  await c.task.end(at);
  expect(existsSync(join(home, 'sessions'))).toBe(false);
  await expect(c.task.request({ session: '', client: 'x', folder, text: 'a' })).rejects.toMatchObject({ data: { reason: 'no window' } });
});

test('a newer program gets a newer hub, and an older window goes on with it', async () => {
  await hub({ version: '0.11.0' });
  const old = await whole({ version: '0.11.0' });
  const vault = old.of('everywhere');
  await vault.call('memory.write', { kind: 'knowledge', title: 'Before', body: 'x', origin: 'user', trust: 'trusted' });
  const launch = vi.fn(() => { void hub({ version: '0.12.0' }); });
  const young = await whole({ version: '0.12.0', launch });
  expect((await young.of('everywhere').call('memory.list', {})).items).toHaveLength(1);
  expect(launch).toHaveBeenCalled();
  expect((await vault.call('memory.list', {})).items).toHaveLength(1);
  // The older one does not push it out again.
  const again = vi.fn();
  await whole({ version: '0.11.0', launch: again });
  expect(again).not.toHaveBeenCalled();
}, 30_000);

test.skipIf(process.platform === 'win32')('several that find what a killed hub left behind: one takes over', async () => {
  for (let round = 0; round < 15; round += 1) {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(`${addressOf(home)}.x`, r));
    linkSync(`${addressOf(home)}.x`, addressOf(home)); // closing removes the name it was given, not this one
    await new Promise((r) => dead.close(r));
    const started = await Promise.all(Array.from({ length: 4 }, () => hub()));
    expect(started.filter(Boolean)).toHaveLength(1);
    expect(await whole()).toBeTruthy();
    clients.pop()!.close();
    await started.find(Boolean)!.close();
  }
}, 30_000);
