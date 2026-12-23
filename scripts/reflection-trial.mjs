// Lets a real model reflect on a made-up vault, and writes down everything it said, so that a person can judge it.
//
//   node scripts/reflection-trial.mjs --url http://localhost:8080/v1 --model my-model [--tasks 20] [--out folder]
//
// The model must speak the OpenAI chat format. A key, if it needs one, comes from TRIAL_API_KEY.
// Never opens an existing vault, and sends nothing off this computer unless --allow-remote is given.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fillDemoVault } from './reflection-demo.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const ANSWER_MS = 10 * 60_000;
const USAGE = 'Usage: node scripts/reflection-trial.mjs --url <base URL> --model <name> [--tasks 20] [--out <folder>] [--allow-remote]';

const refuse = (why) => { console.error(why); process.exit(2); };

let args;
try {
  args = parseArgs({ options: {
    url: { type: 'string' }, model: { type: 'string' }, tasks: { type: 'string', default: '20' }, out: { type: 'string' },
    'allow-remote': { type: 'boolean', default: false },
    source: { type: 'boolean', default: false } // for the tests: run the TypeScript sources instead of the built files
  } }).values;
} catch (error) { refuse(`${error.message}\n${USAGE}`); }
if (!args.url || !args.model) refuse(USAGE);
const tasks = Number(args.tasks);
if (!Number.isInteger(tasks) || tasks < 1 || tasks > 100) refuse('--tasks must be a whole number from 1 to 100');

const url = URL.canParse(args.url) ? new URL(args.url) : null;
if (!url || !/^https?:$/.test(url.protocol)) refuse(`${args.url} is not a web address`);
const here = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
if (!here && !args['allow-remote']) refuse(`${url.hostname} is not this computer. The memories are made up, but if you want to send them there, add --allow-remote.`);

const out = resolve(args.out ?? join(ROOT, 'tmp', `reflection-trial-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`));
const vaultPath = join(out, 'vault.db');
if (existsSync(vaultPath)) refuse(`${vaultPath} already exists. Choose another folder with --out.`);

const built = { client: join(ROOT, 'packages/client-ts/dist/hypersynapse-client.cjs'), service: join(ROOT, `packages/service/dist/hypersynapse-service${process.platform === 'win32' ? '.exe' : ''}`) };
if (!args.source && !(existsSync(built.client) && existsSync(built.service))) refuse('Build HyperSynapse first: npm run build:service and npm run build:client');
const { createVault, reflectionPrompt, readAnswer } = args.source ? await import('../packages/client-ts/src/index.ts') : createRequire(import.meta.url)(built.client);
const service = args.source ? { command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages/service/src/main.ts')] } : { command: built.service };

async function ask(prompt) {
  const res = await fetch(`${url.href.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    redirect: 'error', // a local server must not pass the memories on
    signal: AbortSignal.timeout(ANSWER_MS),
    headers: { 'content-type': 'application/json', ...(process.env.TRIAL_API_KEY && { authorization: `Bearer ${process.env.TRIAL_API_KEY}` }) },
    body: JSON.stringify({ model: args.model, messages: [{ role: 'user', content: prompt }] })
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`the model's server answered ${res.status}: ${text.slice(0, 500)}`);
  const reply = JSON.parse(text)?.choices?.[0]?.message?.content;
  if (typeof reply !== 'string') throw new Error('the reply is not in the OpenAI chat format');
  return reply;
}

// ---- the report -----------------------------------------------------------------------------------

const rows = [];
/** Text of any kind, unchanged, in a fence longer than any inside it. */
const fenced = (text) => {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((f) => f.length + 1)));
  return `${fence}text\n${text}\n${fence}`;
};
const cell = (text) => String(text ?? '').replace(/\s+/g, ' ').replace(/[\\|<`]/g, '\\$&').slice(0, 160);

function report(count, ended) {
  const by = Map.groupBy(rows, (r) => r.stored);
  writeFileSync(join(out, 'report.md'), [
    '# Reflection trial',
    `Model: ${cell(args.model)}. Vault: ${count} made-up memories. ${ended}`,
    `Answers: ${[...by].map(([stored, r]) => `${r.length} ${stored}`).join(', ') || 'none'}.`,
    'Read each result below and decide: would this help next time? Write yes or no in the last column.',
    ['| # | Finder | Result | What it says | Seconds | Worth keeping? |', '|---|---|---|---|---|---|',
      ...rows.map((r, i) => `| ${i + 1} | ${r.finder} | ${r.stored} | ${cell(r.answer?.title ?? r.answer?.reason ?? r.why)} | ${r.seconds} | |`)].join('\n'),
    ...rows.map((r, i) => [
      `## ${i + 1}. ${r.finder}: ${r.stored}`,
      r.question,
      ...r.memories.map((m) => `**${m.kind}${m.outcome ? `, ${m.outcome}` : ''}**\n\n${fenced(`${m.title}\n\n${m.body}`)}`),
      ...(r.answer?.reason ? [`Reason given:\n\n${fenced(String(r.answer.reason))}`] : []),
      ...(r.why ? [`Why not stored:\n\n${fenced(r.why)}`] : []),
      `The model's reply:\n\n${fenced(r.reply)}`
    ].join('\n\n'))
  ].join('\n\n') + '\n');
}

// ---- the run --------------------------------------------------------------------------------------

mkdirSync(out, { recursive: true });
const vault = await createVault({ ...service, vaultPath, appId: 'reflection-trial', defaults: { 'reflection.perDay': tasks } });
let ended = `${tasks} tasks were asked for.`;
let failed = false;
try {
  const count = await fillDemoVault(vault);
  console.log(`Made a demo vault of ${count} memories. Asking ${args.model} at ${url.host}.`);
  let sessionId;
  while (rows.length < tasks) {
    const next = await vault.modelApi.nextReflection(sessionId ? { sessionId } : {});
    if (!next.task) { ended = `It ended after ${rows.length} tasks: ${next.reason ?? 'nothing'}.`; break; }
    const { task } = next;
    sessionId = task.sessionId;
    const began = Date.now();
    const row = { finder: task.finder, question: task.question, memories: task.memories, reply: '', answer: null, stored: 'no reply', seconds: 0 };
    rows.push(row);
    try {
      row.reply = await ask(reflectionPrompt(task));
    } catch (error) {
      row.why = String(error.cause?.message ?? error.message);
      ended = `It ended after ${rows.length} tasks, because the model did not answer.`;
      failed = true;
      console.error(row.why);
      await vault.modelApi.releaseReflection({ taskId: task.id, why: 'model_error' });
    }
    row.seconds = Math.round((Date.now() - began) / 1000);
    if (!failed) {
      row.answer = readAnswer(row.reply);
      if (row.answer) Object.assign(row, await vault.modelApi.answerReflection({ taskId: task.id, answer: row.answer }));
      else {
        Object.assign(row, { stored: 'unusable', why: 'There is no JSON answer in the reply.' });
        await vault.modelApi.releaseReflection({ taskId: task.id, why: 'unusable' });
      }
    }
    report(count, ended); // after every task, so that a run cut short leaves what it has
    console.log(`${rows.length}/${tasks} ${row.finder}: ${row.stored} (${row.seconds} s)`);
    if (failed) break;
  }
  report(count, ended);
} finally {
  await vault.close();
}
console.log(`Written: ${join(out, 'report.md')}`);
process.exitCode = failed ? 1 : 0;
