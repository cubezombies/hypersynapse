import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { VaultError, ERROR_CODES } from '@hypersynapse/protocol';
import { runReflection, type ReflectionService, type ReflectionOptions } from '../src/reflection.js';
import { createVault } from '../src/index.js';

const MIN = 60_000;
beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-12-22T10:00:00.000Z') }); });
afterEach(() => { vi.useRealTimers(); });

let taskNo = 0;
/** A service that hands out as many tasks as asked for, and writes down every call. */
function fake(over: Partial<Record<keyof ReflectionService, any>> = {}, settings: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const values = { 'reflection.enabled': true, 'reflection.idleMinutes': 10, ...settings };
  let open: string | null = null;
  const service = {
    settings: async () => ({ items: Object.entries(values).map(([key, value]) => ({ key, value, source: 'builtin' })) }),
    next: async (p: any) => {
      calls.push(`next ${p.sessionId ?? '-'}`);
      const id = `t${++taskNo}`;
      open = id;
      return { sessionId: 's', task: { id, sessionId: 's', finder: 'used_together', question: 'q?', accepts: ['nothing', 'connection', 'lesson'], expiresAt: new Date(Date.now() + 15 * MIN).toISOString(), memories: [] } };
    },
    answer: async (p: any) => { calls.push(`answer ${JSON.stringify(p.answer)}${p.embedding ? ' +vector' : ''}`); open = null; return { stored: p.answer.type }; },
    release: async (p: any) => { calls.push(`release ${p.why}`); open = null; return { ok: true }; },
    status: async () => ({ enabled: true, running: open !== null, today: 0, perDay: 10, sessionId: open ? 's' : null }),
    ...over
  } as unknown as ReflectionService;
  return { service, calls, values, stopByUser: () => { open = null; } };
}
/** Hand out this many tasks, then say `reason`. */
const only = (n: number, reason: string, f: ReturnType<typeof fake>) => {
  const real = f.service.next;
  let left = n;
  f.service.next = async (p) => { if (left-- > 0) return real(p); f.calls.push(`next ${p.sessionId ?? '-'}`); return { task: null, sessionId: null, reason } as any; };
  return f;
};
const start = (f: { service: ReflectionService }, opts: Partial<ReflectionOptions> = {}) => runReflection(f.service, { ask: async () => '{"type":"nothing"}', ...opts });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const LESSON = '{"type":"lesson","title":"Clear the cache","body":"b","sources":["a","b"],"reason":"r"}';

test('starts after the idle time and works until there is nothing left', async () => {
  const f = only(2, 'nothing', fake());
  const prompts: string[] = [];
  const r = start(f, { ask: async (p) => { prompts.push(p); return '{"type":"nothing"}'; } });
  await pass(9 * MIN);
  expect(f.calls).toEqual([]);
  await pass(2 * MIN);
  expect(f.calls).toEqual(['next -', 'answer {"type":"nothing"}', 'next s', 'answer {"type":"nothing"}', 'next s']);
  expect(prompts[0]).toContain('q?');
  await pass(600 * MIN);
  expect(f.calls).toHaveLength(5);
  r.active();
  await pass(11 * MIN);
  expect(f.calls[5]).toBe('next -');
  await r.stop();
});

test.each(['limit', 'nothing', 'stopped', 'read_only'])('"%s" ends the session until the user has been back', async (reason) => {
  const f = only(0, reason, fake());
  const r = start(f);
  await pass(300 * MIN);
  expect(f.calls).toEqual(['next -']);
  r.active();
  await pass(11 * MIN);
  expect(f.calls).toHaveLength(2);
  await r.stop();
});

test('active() aborts at once, gives the task back and ignores what comes late', async () => {
  const f = fake();
  let signal!: AbortSignal;
  let finish!: (s: string) => void;
  const r = start(f, { ask: (_p, s) => { signal = s; return new Promise((done) => { finish = done; }); } });
  await pass(11 * MIN);
  expect(signal.aborted).toBe(false);
  r.active();
  expect(signal.aborted).toBe(true);
  finish(LESSON);
  await pass(MIN);
  expect(f.calls).toEqual(['next -', 'release user_active']);
  await pass(10 * MIN);
  expect(f.calls[2]).toBe('next -');
  await r.stop();
});

test('active() while a task is on its way gives that one back too', async () => {
  const f = fake();
  const real = f.service.next;
  let let_go!: () => void;
  f.service.next = async (p) => { const t = await real(p); await new Promise<void>((done) => { let_go = done; }); return t; };
  const ask = vi.fn(async () => LESSON);
  const r = start(f, { ask });
  await pass(11 * MIN);
  r.active();
  let_go();
  await pass(1000);
  expect(f.calls).toEqual(['next -', 'release user_active']);
  expect(ask).not.toHaveBeenCalled();
  await r.stop();
});

test('never runs without a stretch of idleness, and active() costs no call', async () => {
  const f = fake();
  const r = start(f);
  for (let i = 0; i < 20; i += 1) { await pass(9 * MIN); r.active(); }
  expect(f.calls).toEqual([]);
  await r.stop();
});

test('the idle time follows the setting', async () => {
  const f = only(0, 'nothing', fake({}, { 'reflection.idleMinutes': 30 }));
  const r = start(f);
  await pass(29 * MIN);
  expect(f.calls).toEqual([]);
  f.values['reflection.idleMinutes'] = 5;
  await pass(2 * MIN);
  expect(f.calls).toEqual(['next -']);
  await r.stop();
});

test('switched off, it waits, and starts once switched on', async () => {
  const f = only(0, 'nothing', fake({}, { 'reflection.enabled': false }));
  const r = start(f);
  await pass(60 * MIN);
  expect(f.calls).toEqual([]);
  f.values['reflection.enabled'] = true;
  await pass(2 * MIN);
  expect(f.calls).toEqual(['next -']);
  await r.stop();
});

test.each([['says no', () => false], ['throws', () => { throw new Error('no'); }]])('mayRun %s: asks again a minute later, in the same session', async (_n, no) => {
  const f = fake();
  let busy = true;
  const r = start(f, { mayRun: () => (busy ? no() : true) });
  await pass(30 * MIN);
  expect(f.calls).toEqual([]);
  busy = false;
  f.service.answer = async () => { busy = true; f.calls.push('answer'); return { stored: 'nothing' } as any; };
  await pass(MIN + 1000);
  expect(f.calls).toEqual(['next -', 'answer']);
  busy = false;
  await pass(MIN);
  expect(f.calls.slice(0, 3)).toEqual(['next -', 'answer', 'next s']);
  await r.stop();
});

test('busy: tries again a minute later', async () => {
  const f = fake();
  const real = f.service.next;
  let n = 0;
  f.service.next = async (p) => (n++ < 3 ? { task: null, sessionId: null, reason: 'busy' } as any : n > 4 ? { task: null, sessionId: null, reason: 'limit' } as any : real(p));
  const r = start(f);
  await pass(20 * MIN);
  expect(f.calls).toEqual(['next -', 'answer {"type":"nothing"}']);
  await r.stop();
});

test.each([['rejects', async () => { throw new Error('offline'); }], ['throws', () => { throw new Error('offline'); }]])('a model that %s is asked once per absence', async (_n, ask) => {
  const f = fake();
  const spy = vi.fn(ask as any);
  const r = start(f, { ask: spy as any });
  await pass(600 * MIN);
  expect(spy).toHaveBeenCalledTimes(1);
  expect(f.calls).toEqual(['next -', 'release model_error']);
  r.active();
  await pass(600 * MIN);
  expect(spy).toHaveBeenCalledTimes(2);
  await r.stop();
});

test('a model that never answers is given up before the task runs out', async () => {
  const f = fake();
  let signal!: AbortSignal;
  const r = start(f, { ask: (_p, s) => { signal = s; return new Promise(() => {}); } });
  await pass(26 * MIN);
  expect(signal.aborted).toBe(true);
  expect(f.calls).toEqual(['next -', 'release model_error']);
  await r.stop();
});

test('replies it cannot read: goes on, but only three in a row', async () => {
  const f = fake();
  const replies = ['hm', undefined, '{"type":"nothing"}', 'a', 'b', 'c', 'd'];
  const r = start(f, { ask: async () => replies.shift() as string });
  await pass(60 * MIN);
  expect(f.calls.filter((c) => !c.startsWith('next'))).toEqual(['release unusable', 'release unusable', 'answer {"type":"nothing"}', 'release unusable', 'release unusable', 'release unusable']);
  expect(replies).toEqual(['d']);
  await r.stop();
});

test('answers the vault refuses count as unusable', async () => {
  const f = fake({ answer: async () => ({ stored: 'refused', why: 'x' }) });
  const ask = vi.fn(async () => LESSON);
  const r = start(f, { ask });
  await pass(60 * MIN);
  expect(ask).toHaveBeenCalledTimes(3);
  await r.stop();
});

test('embed is used for a lesson, and its failure costs only the vector', async () => {
  for (const [embed, mark] of [
    [async () => ({ modelId: 'm', vector: [1] }), ' +vector'], [async () => { throw new Error('x'); }, ''], [() => new Promise(() => {}), ''], [async () => ({ vector: 'junk' }), '']
  ] as const) {
    const f = only(1, 'nothing', fake());
    const r = start(f, { ask: async () => LESSON, embed: embed as any });
    await pass(12 * MIN);
    expect(f.calls[1]).toBe(`answer ${LESSON}${mark}`);
    await r.stop();
  }
  const embed = vi.fn();
  const f = only(1, 'nothing', fake());
  const r = start(f, { embed });
  await pass(12 * MIN);
  expect(embed).not.toHaveBeenCalled();
  await r.stop();
});

test('Stop in the window stops the model within seconds', async () => {
  const f = fake();
  let signal!: AbortSignal;
  const r = start(f, { ask: (_p, s) => { signal = s; return new Promise(() => {}); } });
  await pass(11 * MIN);
  f.stopByUser();
  await pass(6000);
  expect(signal.aborted).toBe(true);
  await pass(60 * MIN);
  expect(f.calls.filter((c) => c.startsWith('next'))).toHaveLength(1);
  await r.stop();
});

test('a failing service ends the session quietly; an older one is asked only once ever', async () => {
  const down = fake({ next: async () => { down.calls.push('next'); throw new Error('gone'); } });
  const r = start(down);
  await pass(60 * MIN);
  expect(down.calls).toEqual(['next']);
  r.active();
  await pass(60 * MIN);
  expect(down.calls).toEqual(['next', 'next']);
  await r.stop();
  const old = fake({ next: async () => { old.calls.push('next'); throw new VaultError(ERROR_CODES.METHOD_NOT_FOUND, 'unknown method'); } });
  const o = start(old);
  await pass(60 * MIN);
  o.active();
  await pass(60 * MIN);
  expect(old.calls).toEqual(['next']);
  await o.stop();
});

test('after the computer slept, the idle time starts over', async () => {
  const f = only(0, 'nothing', fake());
  const r = start(f);
  await pass(5 * MIN);
  vi.setSystemTime(Date.now() + 8 * 60 * MIN);
  await pass(9 * MIN);
  expect(f.calls).toEqual([]);
  await pass(3 * MIN);
  expect(f.calls).toEqual(['next -']);
  await r.stop();
});

test('stop() while the model thinks does not wait for it, and ends everything', async () => {
  const f = fake();
  let signal!: AbortSignal;
  const r = start(f, { ask: (_p, s) => { signal = s; return new Promise(() => {}); } });
  await pass(11 * MIN);
  await r.stop();
  expect(signal.aborted).toBe(true);
  expect(f.calls).toEqual(['next -', 'release closing']);
  r.active();
  await pass(100 * MIN);
  expect(f.calls).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

// ---- with the real service -----------------------------------------------------------------------

test('two failures become a labelled lesson; one reflection at a time; close() stops it', async () => {
  vi.useRealTimers();
  const ROOT = resolve(import.meta.dirname, '..', '..', '..');
  const dir = join(ROOT, 'tmp', `client-reflect-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const vault = await createVault({ command: process.execPath, args: ['--import', 'tsx', join(ROOT, 'packages', 'service', 'src', 'main.ts')], vaultPath: join(dir, 'vault.db'), appId: 'test' });
  for (const s of ['the release build shows the old window', 'the release build shows the old settings window']) await vault.modelApi.recordExperience({ situation: s, approach: 'rebuilt', outcome: 'failure' });

  // The timer is tested above; here the idle time is skipped, not the rest.
  const asked: string[] = [];
  const session = runReflection({ next: vault.modelApi.nextReflection, answer: vault.modelApi.answerReflection, release: vault.modelApi.releaseReflection, status: () => vault.userApi.reflectionStatus({}), settings: async () => ({ items: [{ key: 'reflection.idleMinutes', value: 0, source: 'user' }, { key: 'reflection.enabled', value: true, source: 'user' }] }) as any }, {
    ask: async (p) => {
      asked.push(p);
      const sources = [...p.matchAll(/<memory id="([^"]+)"/g)].map((m) => m[1]);
      return `Here you go: ${JSON.stringify({ type: 'lesson', title: 'Clear the cache first', body: 'Old output was shipped.', sources, reason: 'both shipped old output' })}`;
    }
  }, { tickMs: 20 });
  await vi.waitFor(async () => expect((await vault.userApi.catchUp({})).sections.some((s) => s.id === 'reflected')).toBe(true), { timeout: 10_000 });
  await session.stop();
  // What it is asked after that is which tasks the new lesson is about.
  expect(asked.filter((p) => !p.includes('<memory id="s"'))).toHaveLength(1);
  const item = (await vault.userApi.catchUp({})).sections.find((s) => s.id === 'reflected')!.items[0];
  expect(await vault.userApi.get({ id: item.memoryIds[0] })).toMatchObject({ kind: 'lesson', fromReflection: true, confidence: 0.3 });
  expect(await vault.userApi.undoReflection({ reflectionId: item.reflection!.id })).toEqual({ undone: 1, kept: [] });

  const one = vault.startReflection({ ask: async () => '' });
  expect(() => vault.startReflection({ ask: async () => '' })).toThrow(/already/);
  await one.stop();
  vault.startReflection({ ask: async () => '' });
  await one.stop(); // again: it must not let go of the new one
  expect(() => vault.startReflection({ ask: async () => '' })).toThrow(/already/);
  await vault.close();
}, 30_000);

test('waking the computer during a pause does not start the model', async () => {
  const f = only(1, 'nothing', fake());
  let may = false;
  const r = start(f, { mayRun: () => may });
  await pass(12 * MIN);
  expect(f.calls).toEqual([]);
  may = true;
  vi.setSystemTime(Date.now() + 8 * 60 * MIN); // the lid was closed all night
  await pass(9 * MIN);
  expect(f.calls).toEqual([]); // whoever opened it is here
  await pass(3 * MIN);
  expect(f.calls[0]).toBe('next -');
  await r.stop();
});

test('a second stop() waits for the first', async () => {
  const f = fake();
  const release = f.service.release;
  f.service.release = async (p) => { await new Promise((r) => setTimeout(r, 400)); return release(p); };
  const r = start(f, { ask: () => new Promise(() => {}) });
  await pass(11 * MIN);
  void r.stop();
  let done = false;
  void r.stop().then(() => { done = true; });
  await pass(100);
  expect(done).toBe(false);
  await pass(400);
  expect(done).toBe(true);
  expect(f.calls.at(-1)).toBe('release closing');
});
