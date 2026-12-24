import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { build } from 'vite';
import { startHub, type Hub } from '../src/hub.js';
import { connectHub, type HubClient } from '../src/hubClient.js';
import { openMemoryWindow } from '../src/memoryWindow.js';
import { findBrowser, type OpenWindow } from '../src/window.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const browser = findBrowser();
let dir: string;
let hub: Hub;
let client: HubClient;
let open: OpenWindow | null = null;

beforeAll(() => build({ root: join(ROOT, 'packages', 'ui'), logLevel: 'error' }).then(() => {}), 60_000);
beforeEach(async () => {
  dir = join(ROOT, 'tmp', `mw-${process.pid}-${Date.now()}`);
  for (const p of ['shop', 'mill']) mkdirSync(join(dir, p, '.git'), { recursive: true });
  hub = (await startHub({ home: join(dir, 'home'), command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')] }))!;
  client = await connectHub({ home: join(dir, 'home'), launch: () => {} });
});
afterEach(async () => {
  await open?.close();
  open = null;
  client.close();
  await hub.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
});
const show = (folder?: string) => openMemoryWindow({ home: join(dir, 'home'), hub: client, folder, browser, flags: ['--headless=new'] });
const until = (js: string) => expect.poll(() => open!.run(js).catch((e) => String(e)), { timeout: 15_000 }).toBe(true);
const says = (text: string) => until(`document.body.innerText.includes(${JSON.stringify(text)})`);

test.skipIf(!browser)('the real window shows a project, switches, and leaves one out; a second start only asks the first', async () => {
  const { id } = await client.project(join(dir, 'shop'));
  await client.of(id).call('memory.write', { kind: 'knowledge', title: 'The shop port', body: '8123', origin: 'user', trust: 'trusted' });
  await client.of('everywhere').call('memory.write', { kind: 'knowledge', title: 'True everywhere', body: 'x', origin: 'user', trust: 'trusted' });

  open = await show(join(dir, 'shop', 'deep'));
  await says('The shop port');
  expect(await open!.run(`[...document.querySelector('#vault-choice').options].map((o) => o.text)`)).toEqual(['Everywhere', 'shop']);
  expect(await open!.run(`document.body.innerText.includes('True everywhere')`)).toBe(false);

  await open!.run(`(() => { const s = document.querySelector('#vault-choice'); s.value = 'everywhere'; s.dispatchEvent(new Event('change')); })()`);
  await says('True everywhere');

  // Shown already: nothing that is being written there is lost.
  await open!.run('window.stays = 1');
  expect(await show()).toBeNull();
  expect(await open!.run('window.stays')).toBe(1);

  expect(await show(join(dir, 'mill'))).toBeNull();
  await until(`document.querySelector('#vault-choice')?.selectedOptions[0].text === 'mill'`);

  await open!.run('window.stays = 2');
  expect(await show(join(dir, 'mill'))).toBeNull();
  expect(await open!.run('window.stays')).toBe(2);

  await client.setProject({ id, excluded: true });
  expect(await show(join(dir, 'shop'))).toBeNull();
  await says('shop is left out');
  await open!.run(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Take it back in').click()`);
  await says('The shop port');
  expect((await client.project(join(dir, 'shop'))).excluded).toBe(false);
}, 60_000);

test('without a browser it says what is needed, and the next try is not blocked', async () => {
  for (let i = 0; i < 2; i += 1) await expect(openMemoryWindow({ home: join(dir, 'home'), hub: client, browser: null })).rejects.toThrow('needs Edge, Chrome');
});
