import { readFileSync, readdirSync, mkdirSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { join, sep } from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, VaultError, type MethodName } from '@hypersynapse/protocol';
import { addressOf } from './home.js';
import type { HubClient } from './hubClient.js';
import { parse, readLines } from './lines.js';
import { EVERYWHERE } from './vaults.js';
import { findBrowser, openWindow, type OpenWindow } from './window.js';

export const NO_BROWSER = 'The memory window needs Edge, Chrome, Brave or Chromium, and none was found. If one is installed elsewhere, name its program in HYPERSYNAPSE_BROWSER.';
const ANSWERS_MS = 5000;

/** The page as it was built: inside the shipped program, or beside the source. */
export function pageFiles(): Map<string, Buffer> {
  if (isSea()) return new Map(Object.entries(JSON.parse(getAsset('ui.json', 'utf8')) as Record<string, string>).map(([path, data]) => [path, Buffer.from(data, 'base64')]));
  const dist = fileURLToPath(new URL('../../ui/dist', import.meta.url));
  try {
    return new Map(readdirSync(dist, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
      .map((f) => { const path = join(f.parentPath, f.name); return [path.slice(dist.length + 1).replaceAll(sep, '/'), readFileSync(path)]; }));
  } catch { throw new Error('the window was not built: run npm run build:ui'); }
}

/** What the page may call: the vault that is chosen, and the choice. */
export function windowCalls(hub: HubClient, first: string) {
  let current = first;
  return {
    choose: (id: string) => { current = id; },
    calls: {
      vaultCall: (method: string, params: unknown): Promise<unknown> => hub.of(current).call(method as MethodName, params as never),
      async vaultHost(method: string, params: any): Promise<unknown> {
        const projects = await hub.projects();
        switch (method) {
          case 'vaults': {
            if (current !== EVERYWHERE && !projects.some((p) => p.id === current)) current = EVERYWHERE;
            return { current, items: [{ id: EVERYWHERE, name: 'Everywhere', fixed: true }, ...projects.map((p) => ({ id: p.id, name: p.name, leftOut: p.excluded })).sort((a, b) => a.name.localeCompare(b.name))] };
          }
          case 'choose':
            if (params?.id !== EVERYWHERE && !projects.some((p) => p.id === params?.id)) break;
            current = params.id;
            return null;
          case 'change': return hub.setProject({ id: params?.id, name: params?.name, excluded: params?.leftOut });
        }
        throw new VaultError(ERROR_CODES.INVALID_PARAMS, 'the window cannot do this');
      }
    }
  };
}

/** Asks the window that is open already to come to the front, with this project if one is given. False when there is none. */
const askOpenWindow = (address: string, project: string | undefined) => new Promise<boolean>((done, fail) => {
  const socket = connect(address, () => { socket.write(`${JSON.stringify({ project })}\n`); });
  const late = setTimeout(() => { socket.destroy(); fail(new Error('the window that is open does not answer')); }, ANSWERS_MS);
  socket.on('error', () => { clearTimeout(late); done(false); });
  socket.on('data', () => { clearTimeout(late); socket.destroy(); done(true); });
});

export interface MemoryWindowOptions {
  home: string;
  hub: HubClient;
  /** The project to show first, by a folder in it. */
  folder?: string;
  browser?: string | null;
  flags?: string[];
  onLog?: (line: string) => void;
}

/** Opens the memory window, or brings the one of this home folder to the front: then there is nothing to wait for, and it is null. */
export async function openMemoryWindow({ home, hub, folder, browser = findBrowser(), flags, onLog }: MemoryWindowOptions): Promise<OpenWindow | null> {
  const project = folder === undefined ? undefined : (await hub.project(folder)).id;
  const place = join(home, 'window');
  mkdirSync(place, { recursive: true, mode: 0o700 });
  const address = addressOf(place);
  const view = windowCalls(hub, project ?? EVERYWHERE);
  let window: OpenWindow | undefined;

  const server: Server = createServer((socket) => {
    socket.on('error', () => {});
    readLines(socket, 10_000, (text) => void (async () => {
      const wanted = parse(text)?.project;
      if (typeof wanted === 'string' && (await hub.projects()).some((p) => p.id === wanted)) {
        view.choose(wanted);
        await window?.run('location.reload()');
      }
      await window?.toFront();
      socket.end('ok\n');
    })().catch(() => socket.destroy()));
  });
  const listen = () => new Promise<boolean>((done, fail) => {
    server.once('error', (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? done(false) : fail(error)));
    server.listen(address, () => done(true));
  });
  if (!await listen()) {
    if (await askOpenWindow(address, project)) return null;
    // On Linux and macOS the file of a window that was killed stays behind.
    if (process.platform !== 'win32') try { unlinkSync(address); } catch { /* another one was quicker */ }
    if (!await listen()) throw new Error('another window is just opening or closing: try again');
  }
  try {
    if (!browser) throw new Error(NO_BROWSER);
    window = await openWindow({ browser, files: pageFiles(), profile: join(place, 'browser'), calls: view.calls, flags, onLog });
  } catch (error) { server.close(); throw error; }
  const closed = window.closed.then(() => { server.close(); });
  return { ...window, closed };
}
