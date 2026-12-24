// Ten windows of coding tools at once, while the hub they share is killed again and again. Checks that every write a window was
// told about is there afterwards, and says how long a request waited for its memories.
//   node --import tsx scripts/torture-hub.mjs [--seconds 40] [--windows 10] [--source]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connectHub } from '../packages/connector/src/hubClient.ts';
import { Db } from '../packages/service/src/store/sqlite.ts';

const arg = (name, value) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? value : Number(process.argv[i + 1]); };
const [SECONDS, WINDOWS] = [arg('seconds', 40), arg('windows', 10)];
const ROOT = resolve(import.meta.dirname, '..');
const EXE = join(ROOT, 'packages', 'service', 'dist', process.platform === 'win32' ? 'hypersynapse-service.exe' : 'hypersynapse-service');
const program = !process.argv.includes('--source') && existsSync(EXE) ? [EXE] : [process.execPath, '--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'program.ts')];
const dir = join(ROOT, 'tmp', `torture-hub-${process.pid}`);
const home = join(dir, 'home');
const PROJECTS = ['shop', 'mill', 'farm'];
for (const p of PROJECTS) mkdirSync(join(dir, p, '.git'), { recursive: true });

const hubs = new Set();
const launch = () => {
  const child = spawn(program[0], [...program.slice(1), 'hub', '--home', home], { env: { ...process.env, HYPERSYNAPSE_HUB_IDLE_MS: '1500' }, stdio: 'ignore', windowsHide: true });
  hubs.add(child);
  child.once('exit', () => hubs.delete(child));
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const end = Date.now() + SECONDS * 1000;
const kept = new Map(); // memory id -> [vault, title]
const waits = [];
let refused = 0;
let kills = 0;

async function window(n) {
  const folder = join(dir, PROJECTS[n % PROJECTS.length]);
  const hub = await connectHub({ home, launch });
  const at = { session: `w${n}`, client: 'claude-code', folder };
  for (let i = 0; Date.now() < end; i += 1) {
    try {
      const { id } = await hub.project(folder);
      const vault = i % 5 ? id : 'everywhere';
      const title = `Window ${n} note ${i}`;
      const { memory } = await hub.of(vault).call('memory.write', { kind: 'knowledge', title, body: `deploy step ${i} of ${n}`, origin: 'model', trust: 'untrusted' });
      kept.set(memory.id, [vault, title]);
      const from = performance.now();
      await hub.task.request({ ...at, text: `Do deploy step ${i}` });
      waits.push(performance.now() - from);
      await hub.task.result({ ...at, id: `c${i}`, tool: 'Bash', command: `step ${i}`, output: 'Exit code 1', failed: i % 2 === 0 });
    } catch { refused += 1; } // the hub was killed under it: a real tool goes on without memories
    await pause(20 + Math.random() * 60);
  }
  hub.close();
}
async function killer() {
  while (Date.now() < end - 2000) {
    await pause(1500 + Math.random() * 3000);
    for (const h of hubs) if (h.kill('SIGKILL')) kills += 1;
  }
}

await Promise.all([killer(), ...Array.from({ length: WINDOWS }, (_, n) => window(n))]);
for (let left = 300; hubs.size && left; left -= 1) await pause(100); // they end on their own
if (hubs.size) throw new Error('a hub did not end');

const files = new Map([['everywhere', join(home, 'everywhere.db')], ...readdirSync(join(home, 'projects')).filter((f) => f.endsWith('.db')).map((f) => [f.slice(0, -3), join(home, 'projects', f)])]);
let lost = 0;
let tasks = 0;
for (const [vault, file] of files) {
  const db = new Db(file, { readonly: true });
  const sound = db.prepare('PRAGMA integrity_check').get();
  if (Object.values(sound)[0] !== 'ok') { console.error(`${vault} is damaged`); process.exitCode = 1; }
  const titles = new Map(db.prepare('SELECT id, title FROM memories').all().map((r) => [r.id, r.title]));
  for (const [id, [where, title]] of kept) if (where === vault && titles.get(id) !== title) { lost += 1; console.error(`lost: ${title}`); }
  tasks += Number(db.prepare('SELECT count(*) AS n FROM experiences').get().n);
  db.close();
}
waits.sort((a, b) => a - b);
const part = (p) => Math.round(waits[Math.floor(waits.length * p)] ?? 0);
console.log(`${WINDOWS} windows, ${SECONDS} s, hub killed ${kills} times: ${kept.size} writes confirmed, ${lost} lost, ${tasks} tasks recorded, ${refused} calls cut off`);
console.log(`a request waited ${part(0.5)} ms (median), ${part(0.95)} ms (95 %), ${part(1 - 1 / waits.length)} ms (longest)`);
if (lost || !kept.size) process.exitCode = 1;
if (!process.exitCode) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
