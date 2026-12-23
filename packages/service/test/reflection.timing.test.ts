import { test, expect } from 'vitest';
import { appendFileSync } from 'node:fs';
import { FINDERS } from '@hypersynapse/protocol';
import { reflectVault } from './reflectHarness.js';
import { find } from '../src/reflection/finders.js';
import { toBlob } from '../src/embeddings/embeddings.js';

const KINDS = ['episode', 'knowledge', 'lesson', 'skill', 'preference', 'entity'];
const WORDS = Array.from({ length: 3000 }, (_, i) => `word${i}`);

/** 50,000 memories with 40-word bodies; nothing in them matches, so every finder looks at all it may. */
export function big(vectors: boolean, rare = false) {
  const v = reflectVault();
  let r = 7;
  const next = (n: number) => { r = (r * 1103515245 + 12345) % 2147483648; return r % n; };
  const ins = v.db.prepare(`INSERT INTO memories(id, kind, title, body, tags, status, origin, trust, confidence, priority, created_at, updated_at, app_id, recall_count, last_used_at)
    VALUES(?, ?, ?, ?, ?, 'active', 'model', 'untrusted', 0.4, NULL, ?, ?, 'vy', ?, ?)`);
  const exp = v.db.prepare('INSERT INTO experiences(memory_id, situation, outcome, data_json) VALUES(?, ?, ?, ?)');
  const emb = v.db.prepare('INSERT INTO embeddings(memory_id, model_id, dims, vector) VALUES(?, ?, 384, ?)');
  const tie = v.db.prepare('INSERT OR IGNORE INTO associations(a, b, strength, uses, updated_at) VALUES(?, ?, ?, 1, ?)');
  const link = v.db.prepare("INSERT OR IGNORE INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, 'related', ?)");
  const id = (i: number) => `01SEED${String(i).padStart(8, '0')}`;
  const t = v.iso();
  v.db.exec('BEGIN');
  for (let i = 0; i < 50_000; i += 1) {
    const kind = KINDS[i % KINDS.length];
    const words = (n: number) => Array.from({ length: n }, () => WORDS[next(3000)]).join(' ');
    const situation = words(8);
    ins.run(id(i), kind, situation, words(40), JSON.stringify([`tag${i}`]), t, t, next(20), t);
    if (kind === 'episode') exp.run(id(i), situation, i % 4 ? 'failure' : 'success', JSON.stringify({ situation, approach: 'a', outcome: 'failure' }));
    if (vectors) emb.run(id(i), 'm', toBlob(Float32Array.from({ length: 384 }, () => next(2000) / 1000 - 1)));
  }
  for (let i = 0; i < 50_000; i += 1) {
    const [a, b] = [id(next(50_000)), id(next(50_000))].sort();
    if (a !== b) { tie.run(a, b, 0.5, t); link.run(`l${i}`, a, b, t); }
  }
  v.db.exec('COMMIT');
  // The other extreme: the few that qualify are the oldest, and every row is read to find them.
  if (rare) v.db.exec("UPDATE memories SET kind = 'entity', recall_count = 0 WHERE seq > 900; DELETE FROM experiences WHERE memory_id > '01SEED00000900'");
  return v;
}

test.each([['without vectors', false, false], ['with vectors', true, false], ['when few qualify', false, true]])('50,000 memories: each finder answers within 300 ms %s', (_name, vectors, rare) => {
  const v = big(vectors, rare);
  const slow: string[] = [];
  for (const f of FINDERS) {
    find(v.ctx, f);
    for (let i = 0; i < 5; i += 1) {
      const from = performance.now();
      find(v.ctx, f);
      const ms = performance.now() - from;
      if (process.env.SHOW) appendFileSync(process.env.SHOW, `${_name} ${f} ${Math.round(ms)}\n`);
      if (ms > 300) slow.push(`${f} ${Math.round(ms)} ms`);
    }
  }
  // The worst a call for a task can do is to ask all five.
  const from = performance.now();
  for (const f of FINDERS) find(v.ctx, f);
  const all = performance.now() - from;
  if (process.env.SHOW) appendFileSync(process.env.SHOW, `${_name} all ${Math.round(all)}\n`);
  if (all > 300) slow.push(`all five ${Math.round(all)} ms`);
  expect(slow).toEqual([]);
  v.close();
}, 180_000);
