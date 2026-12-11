import { test, expect } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join, resolve } from 'node:path';
import { freshDir } from './helpers.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const MAIN = join(ROOT, 'packages', 'service', 'src', 'main.ts');

function start(vault: string): { child: ChildProcessWithoutNullStreams; responses: any[]; send(o: unknown): void } {
  const child = spawn(process.execPath, ['--import', 'tsx', MAIN, '--vault', vault, '--app', 'vy'], { cwd: ROOT, windowsHide: true });
  const responses: any[] = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      responses.push(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
    }
  });
  return { child, responses, send: (o) => child.stdin.write(JSON.stringify(o) + '\n') };
}

const until = async (cond: () => boolean, ms = 20000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('a service killed mid-write leaves no partial memory', async () => {
  const vault = join(freshDir('crash'), 'vault.db');
  const a = start(vault);
  for (let i = 1; i <= 50; i += 1) {
    a.send({ jsonrpc: '2.0', id: i, method: 'memory.write', params: { kind: 'knowledge', title: `crash memory ${i}`, body: `body ${i}`, origin: 'user', trust: 'trusted' } });
  }
  await until(() => a.responses.length >= 10);
  a.child.kill('SIGKILL');
  await new Promise((r) => a.child.on('exit', r));

  const b = start(vault);
  b.send({ jsonrpc: '2.0', id: 1, method: 'memory.list', params: { limit: 500 } });
  await until(() => b.responses.some((r) => r.id === 1));
  const items = b.responses.find((r) => r.id === 1).result.items as any[];
  expect(items.length).toBeGreaterThanOrEqual(10);

  // Every surviving memory is whole: its written event exists and full-text search finds it by title.
  const { DatabaseSync } = await import('node:sqlite');
  b.send({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: {} });
  await new Promise((r) => b.child.on('exit', r));
  const db = new DatabaseSync(vault, { readOnly: true });
  for (const m of items) {
    expect(db.prepare("SELECT 1 FROM events WHERE type='written' AND memory_id=?").get(m.id)).toBeTruthy();
    const n = m.title.split(' ').pop();
    expect(db.prepare('SELECT m.id FROM memories_fts f JOIN memories m ON m.seq = f.rowid WHERE memories_fts MATCH ?').all(`"crash" AND "memory" AND "${n}"`).map((r: any) => r.id)).toContain(m.id);
  }
  expect(db.prepare("SELECT count(*) AS n FROM events WHERE type='written'").get()).toEqual({ n: items.length });
  db.close();
}, 60000);
