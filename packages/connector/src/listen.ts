import { unlinkSync } from 'node:fs';
import { connect, type Server } from 'node:net';
import { join } from 'node:path';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const listen = (server: Server, address: string) => new Promise<boolean>((done, fail) => {
  const failed = (error: NodeJS.ErrnoException) => (error.code === 'EADDRINUSE' ? done(false) : fail(error));
  server.once('error', failed);
  server.listen(address, () => { server.off('error', failed); done(true); });
});

const answers = (address: string) => new Promise<boolean>((done) => {
  const s = connect(address, () => { s.destroy(); done(true); });
  s.on('error', () => done(false));
});

/** Runs the work while no other program does the same. The system itself ends the lock of a program that is killed. */
async function alone<T>(place: string, work: () => Promise<T>): Promise<T> {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const lock = new DatabaseSync(join(place, 'starting.lock'), { timeout: 0 });
  try {
    for (let left = 200; ; left -= 1) {
      try { lock.exec('BEGIN EXCLUSIVE'); break; } catch (error) { if (!left) throw error; }
      await pause(25);
    }
    return await work();
  } finally { lock.close(); }
}

/** Listens, unless another program does already: then false. `place` is the folder all of them share. */
export async function listenAlone(server: Server, address: string, place: string): Promise<boolean> {
  for (let left = 20; ; left -= 1) {
    if (await listen(server, address)) return true;
    if (await answers(address)) return false;
    // On Linux and macOS the file of a program that was killed stays behind. Only one may take it away: the next one would
    // take away the file of the first.
    if (process.platform !== 'win32') {
      return alone(place, async () => {
        await pause(50); // for one that has made its file and is about to listen
        if (await answers(address)) return false;
        try { unlinkSync(address); } catch { /* gone by itself */ }
        return listen(server, address);
      });
    }
    if (!left) return false;
    await pause(100); // one that is ending still has the name
  }
}
