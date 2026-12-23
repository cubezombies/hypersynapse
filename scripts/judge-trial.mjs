// Measures how well a real model says which tasks a lesson is about. Every task and lesson here is made up.
//
//   node scripts/judge-trial.mjs --url http://localhost:8080/v1 --model my-model --set tune
//
// The wording of the question is changed only against the set "tune". The set "final" is run once, at the end.
// The model must speak the OpenAI chat format. A key, if it needs one, comes from TRIAL_API_KEY.
// Exit code 0: good enough. 1: not good enough. 2: it could not be measured.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { register } from 'tsx/esm/api';
import { askModel, modelUrl } from './ask-model.mjs';

const AT_ONCE = 20;
const RIGHT = 0.9;
const FOUND = 0.7;
const USAGE = 'Usage: node scripts/judge-trial.mjs --url <base URL> --model <name> --set tune|final [--allow-remote]';
const refuse = (why) => { console.error(why); process.exit(2); };

let args;
try {
  args = parseArgs({ options: { url: { type: 'string' }, model: { type: 'string' }, set: { type: 'string' }, 'allow-remote': { type: 'boolean', default: false } } }).values;
} catch (error) { refuse(`${error.message}\n${USAGE}`); }
if (!args.url || !args.model || !['tune', 'final'].includes(args.set)) refuse(USAGE);
const url = modelUrl(args.url, args['allow-remote'], refuse);

register();
const { reflectionPrompt, readAnswer } = await import('../packages/client-ts/src/index.ts');
const { MATCH_QUESTIONS, REFLECTION_ACCEPTS } = await import('../packages/protocol/src/index.ts');

const kinds = JSON.parse(readFileSync(join(import.meta.dirname, 'judge-tasks.json'), 'utf8'))[args.set];
const lessons = kinds.filter((k) => k.lesson).map((k) => ({ of: k.name, kind: 'lesson', ...k.lesson }));
const tasks = kinds.flatMap((k) => k.tasks.map((title) => ({ of: k.name, kind: 'episode', title, body: '' })));

/** The same order in every run, and no order that a model could read something from. */
let seed = 7;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const mixed = (list) => list.map((v) => [random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
const batches = (list) => { const n = Math.ceil(list.length / AT_ONCE); return Array.from({ length: n }, (_, i) => list.filter((_, j) => j % n === i)); };

const questions = [
  ...lessons.flatMap((subject) => batches(mixed(tasks)).map((choices) => ({ way: 'lesson', subject, choices }))),
  ...tasks.flatMap((subject) => batches(mixed(lessons)).map((choices) => ({ way: 'task', subject, choices })))
];

const count = { lesson: { hit: 0, wrong: 0, missed: 0 }, task: { hit: 0, wrong: 0, missed: 0 } };
const mistakes = [];
let unusable = 0;
const began = Date.now();
console.log(`Asking ${args.model} at ${url.host}: ${questions.length} questions of the set "${args.set}".`);
for (const [i, { way, subject, choices }] of questions.entries()) {
  const memories = [subject, ...choices].map((m, n) => ({ id: n ? `c${n}` : 's', kind: m.kind, title: m.title, body: m.body }));
  let reply;
  try {
    reply = await askModel(url, args.model, reflectionPrompt({ id: 't', sessionId: 't', finder: 'same_kind', question: MATCH_QUESTIONS[way], accepts: [...REFLECTION_ACCEPTS.same_kind], expiresAt: new Date(began).toISOString(), memories }));
  } catch (error) { refuse(`Stopped at question ${i + 1}: ${error.cause?.message ?? error.message}`); }
  const answer = readAnswer(reply);
  const ids = answer?.type === 'matches' && Array.isArray(answer.ids) ? new Set(answer.ids) : new Set();
  if (!ids.size && answer?.type !== 'nothing') { unusable += 1; mistakes.push(`no usable answer about "${subject.title}": ${reply.replace(/\s+/g, ' ').slice(-200)}`); }
  choices.forEach((c, n) => {
    const said = ids.delete(`c${n + 1}`);
    const belongs = c.of === subject.of && c.of !== 'none';
    if (said && belongs) count[way].hit += 1;
    else if (said) { count[way].wrong += 1; mistakes.push(`wrongly matched: "${subject.title}" with "${c.title}"`); }
    else if (belongs) { count[way].missed += 1; mistakes.push(`missed: "${subject.title}" with "${c.title}"`); }
  });
  for (const id of ids) { count[way].wrong += 1; mistakes.push(`an id that was never offered, about "${subject.title}": ${String(id).slice(0, 40)}`); }
  if ((i + 1) % 10 === 0) console.log(`${i + 1}/${questions.length}`);
}

const share = (part, all) => (all ? part / all : null);
const percent = (n) => (n === null ? '–' : `${Math.floor(n * 100)} %`);
const rates = ({ hit, wrong, missed }) => ({ right: share(hit, hit + wrong), found: share(hit, hit + missed) });
const both = rates({ hit: count.lesson.hit + count.task.hit, wrong: count.lesson.wrong + count.task.wrong, missed: count.lesson.missed + count.task.missed });
const good = { right: both.right === null || both.right >= RIGHT, found: both.found >= FOUND };
for (const m of mistakes) console.log(`  ${m}`);
console.log(`right    ${percent(both.right)} (at least 90 %) ${good.right ? 'yes' : 'no'}`);
console.log(`found    ${percent(both.found)} (at least 70 %) ${good.found ? 'yes' : 'no'}`);
for (const [way, label] of [['lesson', 'one lesson, many tasks'], ['task', 'one task, many lessons']]) {
  const r = rates(count[way]);
  console.log(`  ${label}: right ${percent(r.right)}, found ${percent(r.found)}`);
}
console.log(`seconds  ${((Date.now() - began) / 1000 / questions.length).toFixed(1)} per question; ${unusable} answers could not be read`);
process.exitCode = good.right && good.found ? 0 : 1;
