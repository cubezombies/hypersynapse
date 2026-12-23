// A stand-in service for supervision tests. Behaviour per run comes from --vault <plan.json>:
// { "runs": ["ok" | "crash" | "silent", ...] }, with the run number kept in <plan.json>.n.
// ok: answers hello and ping, exits on boom, and on repair says it is repairing for `ms` before it answers (`die`: exits instead).
// repairs: the same for 1500 ms before the hello.
// crash: exits at once. silent: never answers.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const plan = process.argv[process.argv.indexOf('--vault') + 1];
const counter = plan + '.n';
const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(n + 1));
const { runs } = JSON.parse(readFileSync(plan, 'utf8'));
const mode = runs[Math.min(n, runs.length - 1)];

if (mode === 'crash') process.exit(3);
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  if (mode === 'silent') return;
  const req = JSON.parse(line);
  if (req.method === 'hello' && mode === 'repairs') {
    send({ jsonrpc: '2.0', method: 'repair', params: { state: 'started' } });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'repair', params: { state: 'finished' } });
      send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '1.0.0', appId: 'test', run: n } });
    }, 1500);
  } else if (req.method === 'repair') {
    send({ jsonrpc: '2.0', method: 'repair', params: { state: 'started' } });
    setTimeout(() => {
      if (req.params.die) process.exit(1);
      send({ jsonrpc: '2.0', method: 'repair', params: { state: 'finished' } });
      if (!req.params.mute) send({ jsonrpc: '2.0', id: req.id, result: { run: n } });
    }, req.params.ms);
  } else if (req.method === 'hello') send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '1.0.0', appId: 'test', run: n } });
  else if (req.method === 'ping') send({ jsonrpc: '2.0', id: req.id, result: { run: n } });
  else if (req.method === 'boom') process.exit(1);
});
// It outlives its app, as a service that hangs would, but not for good: nobody may be there to stop it.
setTimeout(() => process.exit(4), 120_000);
