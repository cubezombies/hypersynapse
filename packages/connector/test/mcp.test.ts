import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startHub, type Hub } from '../src/hub.js';
import { connectHub, type HubClient } from '../src/hubClient.js';
import { serveMcp } from '../src/mcp.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const dir = join(ROOT, 'tmp', `mcp-${process.pid}-${Date.now()}-t`);
const folder = join(dir, 'shop');
let hub: Hub;
let client: HubClient;

beforeAll(async () => {
  mkdirSync(join(folder, '.git'), { recursive: true });
  hub = (await startHub({ home: join(dir, 'home'), command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')] }))!;
  client = await connectHub({ home: join(dir, 'home'), launch: () => {} });
}, 30_000);
afterAll(async () => {
  client.close();
  await hub.close();
  for (let left = 60; ; left -= 1) {
    try { rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (!left) throw error; }
    await new Promise((r) => setTimeout(r, 50));
  }
});

/** A tool's side of the conversation. */
function talk(hubOf: () => Promise<HubClient> = async () => client) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const waiting = new Map<unknown, (m: any) => void>();
  const seen: any[] = [];
  let buffer = '';
  output.on('data', (d) => {
    buffer += d;
    for (let nl; (nl = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(nl + 1)) {
      const m = JSON.parse(buffer.slice(0, nl));
      seen.push(m);
      waiting.get(m.id)?.(m);
    }
  });
  const done = serveMcp({ input, output, folder, hub: hubOf, openWindow: async (at) => `opened for ${at}`, version: '9.9.9' });
  let id = 0;
  const raw = (line: string) => input.write(`${line}\n`);
  const send = (method: string, params?: object) => new Promise<any>((r) => { id += 1; waiting.set(id, r); raw(JSON.stringify({ jsonrpc: '2.0', id, method, params })); });
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
  return { raw, send, seen, waiting, now: (method: string, params = {}) => send(method, { ...params, ...meta }), end: () => { input.end(); return done; } };
}
const tool = async (t: ReturnType<typeof talk>, name: string, args: object) => (await t.now('tools/call', { name, arguments: args })).result;

test('a tool with the newest protocol: discover, list and call without a greeting', async () => {
  const t = talk();
  const { result } = await t.now('server/discover');
  expect(result).toMatchObject({ resultType: 'complete', capabilities: { tools: {} }, _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'hypersynapse', version: '9.9.9' } } });
  expect(result.supportedVersions).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
  const list = (await t.now('tools/list')).result;
  expect(list.resultType).toBe('complete');
  expect(list.tools.map((x: any) => x.name)).toEqual(['remember', 'recall', 'why', 'not_helpful', 'open_window', 'learn']);
  expect(list).toMatchObject({ ttlMs: expect.any(Number), cacheScope: 'public' });
});

test('the window is opened for the folder the tool works in', async () => {
  expect((await tool(talk(), 'open_window', {})).content[0].text).toBe(`opened for ${folder}`);
});

test('a tool with the older protocol: a greeting first', async () => {
  const t = talk();
  const hello = await t.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } });
  expect(hello.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hypersynapse' } });
  t.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  expect((await t.send('ping')).result).toEqual({});
  expect((await t.send('tools/list')).result.tools).toHaveLength(6);
  // One it does not know gets the newest of the older kind.
  expect((await talk().send('initialize', { protocolVersion: '2024-01-01', capabilities: {} })).result.protocolVersion).toBe('2025-11-25');
});

test('an unknown version, an unknown method and broken input are answered as the protocol says', async () => {
  const t = talk();
  const wrong = await t.send('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
  expect(wrong.error).toMatchObject({ code: -32022, data: { requested: '1900-01-01', supported: expect.arrayContaining(['2026-07-28']) } });
  expect((await t.now('resources/list')).error.code).toBe(-32601);
  expect((await t.now('tools/call', { name: 'delete_everything', arguments: {} })).error.code).toBe(-32602);
  const broken = new Promise<any>((r) => t.waiting.set(null, r));
  t.raw('{ nonsense');
  expect((await broken).error.code).toBe(-32700);
  t.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }));
  await t.now('tools/list');
  expect(t.seen.filter((m) => m.id === undefined)).toEqual([]);
});

test('what the model remembers is found again, belongs to the project and is not trusted', async () => {
  const t = talk();
  const saved = await tool(t, 'remember', { title: 'Database port', text: 'The shop database listens on port 5433', kind: 'knowledge' });
  expect(saved.isError).toBe(false);
  const found = await tool(t, 'recall', { query: 'database port' });
  expect(found.content[0].text).toContain('listens on port 5433');
  expect(found.content[0].text).toContain('trust="untrusted"');
  const { id } = await client.project(folder);
  expect((await client.of(id).call('memory.list', {})).items[0]).toMatchObject({ title: 'Database port', origin: 'model', trust: 'untrusted' });
  expect((await client.of('everywhere').call('memory.list', {})).items).toEqual([]);
});

test('recall brings what holds everywhere, too', async () => {
  await client.of('everywhere').call('memory.write', { kind: 'preference', title: 'Language', body: 'Write comments in English for every gadget', origin: 'user', trust: 'trusted' });
  const { content } = await tool(talk(), 'recall', { query: 'gadget comments' });
  expect(content[0].text).toContain('## User preferences');
  expect(content[0].text).toContain('Write comments in English');
});

test('why says where a memory comes from; not_helpful counts against it, and changes no text', async () => {
  const t = talk();
  await tool(t, 'remember', { title: 'Old host', text: 'Deploy to the old host', kind: 'knowledge' });
  const { id } = await client.project(folder);
  const memory = (await client.of(id).call('memory.list', {})).items.find((m) => m.title === 'Old host')!;
  expect((await tool(t, 'why', { memory_id: memory.id })).content[0].text).toMatch(/Old host[\s\S]*the model[\s\S]*not confirmed/);
  expect((await tool(t, 'not_helpful', { memory_id: memory.id })).content[0].text).toContain('user');
  expect(await client.of(id).call('memory.get', { id: memory.id })).toMatchObject({ body: 'Deploy to the old host', status: 'active', unhelpfulCount: 1 });
  expect((await tool(t, 'why', { memory_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).isError).toBe(true);
});

test('a password is refused in words the model can use, and is not repeated', async () => {
  const r = await tool(talk(), 'remember', { title: 'Login', text: 'password: hunter2hunter2' });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/password|credential/);
  expect(JSON.stringify(r)).not.toContain('hunter2');
});

test('wrong arguments and a vault that is not there are told to the model; the tool goes on', async () => {
  const t = talk(async () => { throw new Error('no hub'); });
  expect((await tool(t, 'remember', { title: 'x' })).isError).toBe(true);
  const r = await tool(t, 'recall', { query: 'anything' });
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/not available/);
  expect((await t.now('tools/list')).result.tools).toHaveLength(6);
});

test('a project that is left out gives nothing and takes nothing', async () => {
  const { id } = await client.project(folder);
  await client.setProject({ id, excluded: true });
  const r = await tool(talk(), 'recall', { query: 'database port' });
  await client.setProject({ id, excluded: false });
  expect(r.isError).toBe(false);
  expect(r.content[0].text).not.toContain('5433');
  expect(r.content[0].text).toMatch(/left shop out/);
});

test('it ends when the tool closes the connection', async () => { await talk().end(); });

test('learning: one question after the other, until none is left', async () => {
  const t = talk();
  const vault = client.of((await client.project(folder)).id);
  for (const [i, why] of ['the cache was old', 'the cache was stale again'].entries()) {
    await vault.call('memory.writeExperience', { situation: `Build the shop installer, try ${i}`, approach: 'npm run dist', outcome: 'failure', failed: [{ tried: 'npm run dist', why }] });
  }
  const first = (await tool(t, 'learn', {})).content[0].text;
  const question = /question "([^"]+)"/.exec(first)![1];
  const ids = [...first.matchAll(/<memory id="(\w+)"/g)].map((m) => m[1]);
  expect(ids.length).toBeGreaterThan(1);
  const answer = JSON.stringify({ type: 'lesson', title: 'Clear the cache before building the installer', body: 'Delete the cache folder first.', sources: ids.slice(0, 2), reason: 'both failed on the cache' });
  expect((await tool(t, 'learn', { question, answer: `Here it is: ${answer}` })).content[0].text).toContain('Your last answer: learned a lesson.');
  expect((await tool(t, 'recall', { query: 'shop installer' })).content[0].text).toContain('Delete the cache folder first');
});

test('learning: an answer that is none is put back, one to a made-up question is not accepted', async () => {
  const t = talk();
  const vault = client.of((await client.project(folder)).id);
  for (const why of ['the token had expired', 'the token was too old']) await vault.call('memory.writeExperience', { situation: `Publish the blog: ${why}`, approach: 'npm run publish', outcome: 'failure', failed: [{ tried: 'npm run publish', why }] });
  const question = /question "([^"]+)"/.exec((await tool(t, 'learn', {})).content[0].text)![1];
  expect((await tool(t, 'learn', { question, answer: 'I think so' })).content[0].text).toContain('was not the JSON object');
  expect((await tool(t, 'learn', { question: 'x.y', answer: '{"type":"nothing"}' })).content[0].text).toContain('was not accepted');
});
