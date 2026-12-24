import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** The folder of the vault that all coding tools of this user share. */
export function homeFolder(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HYPERSYNAPSE_HOME) return resolve(env.HYPERSYNAPSE_HOME);
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'HyperSynapse', 'coding');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'HyperSynapse', 'coding');
  return join(env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'hypersynapse', 'coding');
}

/** Where the hub of this folder listens: a named pipe on Windows, a socket file elsewhere. Never a network port. */
export function addressOf(home: string): string {
  const full = resolve(home);
  const id = createHash('sha256').update(process.platform === 'win32' ? full.toLowerCase() : full).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return `\\\\.\\pipe\\hypersynapse-${id}`;
  const socket = join(full, 'hub.sock');
  return Buffer.byteLength(socket) < 100 ? socket : join(tmpdir(), `hypersynapse-${id}.sock`); // the system allows about 104 bytes
}

const wait = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The secret that hub and clients of this folder share. Made by whoever comes first. */
export function tokenOf(home: string): string {
  const file = join(home, 'hub.token');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    const token = randomBytes(32).toString('hex');
    writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  for (let i = 0; i < 20; i += 1) {
    const token = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(token)) return token;
    wait(25); // another process is just writing it
  }
  throw new Error(`${file} is damaged: delete it, and it is made again`);
}
