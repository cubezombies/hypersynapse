import { vaultCtx } from './memHarness.js';
import { writeMemory } from '../src/memory/memories.js';
import { writeExperience } from '../src/learning/experiences.js';
import { labelMemory } from '../src/reflection/labels.js';
import type { Ctx } from '../src/rpc/dispatch.js';
import type { OpenVault } from '../src/store/db.js';

const START = '2026-12-22T10:00:00.000Z';
export const DAY = 86_400_000;

/** A vault with a clock that moves only when told to, and short ways to fill it. */
export function reflectVault(appId = 'vy') {
  const { vault, ctx }: { vault: OpenVault; ctx: Ctx } = vaultCtx(appId);
  let now = Date.parse(START);
  let n = 0;
  ctx.now = () => new Date(now);
  const db = vault.db;
  return {
    vault, ctx, db,
    at: (iso: string) => { now = Date.parse(iso); },
    pass: (ms: number) => { now += ms; },
    iso: () => new Date(now).toISOString(),
    mem: (title: string, over: any = {}): string => writeMemory(ctx, { kind: 'knowledge', title, body: `body${++n}`, origin: 'model', trust: 'untrusted', ...over }).memory.id,
    exp: (situation: string, outcome: 'success' | 'partial' | 'failure' = 'failure', over: any = {}): string =>
      writeExperience(ctx, { situation, approach: `approach${++n}`, outcome, ...over }).memory.id,
    link: (from: string, to: string, type: string): string => {
      const id = `link${++n}`;
      db.prepare('INSERT INTO links(id, from_id, to_id, type, created_at) VALUES(?, ?, ?, ?, ?)').run(id, from, to, type, new Date(now).toISOString());
      return id;
    },
    associate: (x: string, y: string, strength: number, at = new Date(now).toISOString()) => {
      const [a, b] = [x, y].sort();
      db.prepare('INSERT INTO associations(a, b, strength, uses, updated_at) VALUES(?, ?, ?, 1, ?)').run(a, b, strength, at);
    },
    recalled: (id: string, times: number) => db.prepare('UPDATE memories SET recall_count = ? WHERE id = ?').run(times, id),
    reflected: (id: string) => labelMemory(db, id, { reflectionId: null, reason: 'test', at: new Date(now).toISOString() }),
    /** A task of these memories that reached `state`, as if handed out and answered. */
    count: (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
    close: () => vault.close()
  };
}
export type ReflectVault = ReturnType<typeof reflectVault>;
