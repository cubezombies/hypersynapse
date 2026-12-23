import { ERROR_CODES, type ParamsOf, type ReflectionTask, type ResultOf } from '@hypersynapse/protocol';
import { readAnswer, reflectionPrompt } from './reflectionPrompt.js';

export interface ReflectionOptions {
  /** Call the app's model and return its text. Give it no tools and no other context. Stop when `signal` aborts. */
  ask(prompt: string, signal: AbortSignal): Promise<string>;
  /** A vector for a new lesson, so that one already known in other words is recognised. */
  embed?(text: string): Promise<{ modelId: string; vector: number[] }>;
  /** Asked before every task: false while the computer has better things to do. */
  mayRun?(): boolean | Promise<boolean>;
}

export interface Reflection {
  /** The user is here: stop at once and start the idle time over. Call it as often as you like. */
  active(): void;
  /** End it for good. */
  stop(): Promise<void>;
}

/** The calls reflection needs from the vault. */
export interface ReflectionService {
  settings(): Promise<ResultOf<'settings.get'>>;
  next(p: ParamsOf<'reflection.next'>): Promise<ResultOf<'reflection.next'>>;
  answer(p: ParamsOf<'reflection.answer'>): Promise<ResultOf<'reflection.answer'>>;
  release(p: ParamsOf<'reflection.release'>): Promise<unknown>;
  status(): Promise<ResultOf<'reflection.status'>>;
}

const MINUTE = 60_000;
/** A task lasts 15 minutes; give up a little before, so that it can still be given back. */
const MARGIN_MS = 10_000;
const LONGEST_MS = 15 * MINUTE - MARGIN_MS;
const WATCH_MS = 5000;
const EMBED_MS = 30_000;
const UNUSABLE_IN_A_ROW = 3;

type Release = ParamsOf<'reflection.release'>['why'];

/** Waits for the user to be away, then works through tasks one at a time. Never throws into the app. */
export function runReflection(service: ReflectionService, opts: ReflectionOptions, { tickMs = MINUTE, onStop }: { tickMs?: number; onStop?: () => void } = {}): Reflection {
  let lastActive = Date.now();
  let lastTick = lastActive;
  /** Goes up whenever what runs must stop: whoever began under an older number does nothing more. */
  let epoch = 0;
  let running = false;
  /** A session ended by itself: the next one needs the user to have been back. */
  let rested = false;
  /** The computer slept during a session: it waits a whole idle time again. */
  let woke = false;
  let over = false;
  let stopping: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  let out: { id: string; abort: AbortController } | null = null;

  const after = (ms: number, fn: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
    timer.unref?.();
  };
  const pause = (ms: number) => new Promise<void>((resolve) => { wake = resolve; after(ms, resolve); });
  /** Whether the time since `then` has a hole in it: the computer slept, or its clock was set. */
  const slept = (then: number) => { const gap = Date.now() - then; return gap > 3 * tickMs + 2000 || gap < 0; };
  /** Wait a while during a session. False when someone woke the computer meanwhile: they are here. */
  async function rest(): Promise<boolean> {
    const from = Date.now();
    await pause(tickMs);
    woke = slept(from);
    return !woke;
  }
  const giveBack = (taskId: string, why: Release) => service.release({ taskId, why }).then(() => {}, () => {});

  /** The result of `work`, unless it is aborted or takes longer than `ms`; its late result is dropped. */
  function within<T>(work: () => Promise<T> | T, ms: number, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error('took too long')), Math.max(0, ms));
      limit.unref?.();
      const aborted = () => reject(new Error('aborted'));
      if (signal.aborted) aborted();
      else signal.addEventListener('abort', aborted, { once: true });
      const done = () => { clearTimeout(limit); signal.removeEventListener('abort', aborted); };
      new Promise<T>((r) => { r(work()); }).then(resolve, reject).finally(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  function interrupt(why: Release): Promise<void> {
    epoch += 1;
    running = false;
    clearTimeout(timer);
    wake?.();
    const task = out;
    out = null;
    if (!task) return Promise.resolve();
    task.abort.abort();
    return giveBack(task.id, why);
  }

  async function mayRun(): Promise<boolean> {
    if (!opts.mayRun) return true;
    try { return (await opts.mayRun()) === true; } catch { return false; }
  }

  /** The model's reply, or why there is none. `stopped`: the user ended the session in the window. */
  async function think(task: ReflectionTask, abort: AbortController): Promise<{ reply: string } | 'failed' | 'stopped'> {
    let stopped = false;
    const watch = setInterval(() => {
      service.status().then((s) => {
        if (s.running && s.sessionId === task.sessionId) return;
        stopped = true;
        abort.abort();
      }, () => {});
    }, WATCH_MS);
    watch.unref?.();
    try {
      const left = Math.min(LONGEST_MS, Date.parse(task.expiresAt) - Date.now() - MARGIN_MS);
      return { reply: await within(() => opts.ask(reflectionPrompt(task), abort.signal), left, abort.signal) };
    } catch {
      abort.abort(); // took too long: the model need not go on
      return stopped ? 'stopped' : 'failed';
    } finally {
      clearInterval(watch);
    }
  }

  async function vectorFor(answer: { type?: unknown; title?: unknown; body?: unknown }, signal: AbortSignal) {
    if (!opts.embed || (answer.type !== 'lesson' && answer.type !== 'skill')) return undefined;
    try {
      const e = await within(() => opts.embed!(`${answer.title}\n${answer.body}`), EMBED_MS, signal);
      const vector = Array.from(e.vector);
      return typeof e.modelId === 'string' && e.modelId && vector.length && vector.every(Number.isFinite) ? { modelId: e.modelId, vector } : undefined;
    } catch { return undefined; }
  }

  /** One stretch of idleness. Returns when it is over; throws when the vault does not answer. */
  async function session(mine: number): Promise<void> {
    const live = () => mine === epoch;
    let sessionId: string | undefined;
    let unusable = 0;
    while (live()) {
      const may = await mayRun();
      if (!live()) return;
      if (!may) { if (await rest()) continue; return; }
      const next = await service.next(sessionId ? { sessionId } : {});
      if (!live()) {
        if (next.task) void giveBack(next.task.id, over ? 'closing' : 'user_active');
        return;
      }
      if (!next.task) {
        if (next.reason !== 'busy' && next.reason !== 'off') return;
        if (await rest()) continue;
        return;
      }
      const { task } = next;
      sessionId = task.sessionId;
      const abort = new AbortController();
      out = { id: task.id, abort };
      const thought = await think(task, abort);
      if (!live()) return;
      if (thought === 'stopped') { out = null; return; }
      if (thought === 'failed') { out = null; await giveBack(task.id, 'model_error'); return; }

      const answer = readAnswer(thought.reply);
      let stored = 'refused';
      if (answer) {
        const embedding = await vectorFor(answer, abort.signal);
        if (!live()) return;
        out = null;
        ({ stored } = await service.answer({ taskId: task.id, answer, ...(embedding && { embedding }) }));
      } else {
        out = null;
        await giveBack(task.id, 'unusable');
      }
      unusable = stored === 'refused' ? unusable + 1 : 0;
      if (unusable >= UNUSABLE_IN_A_ROW) return;
    }
  }

  async function tick(): Promise<void> {
    const mine = epoch;
    const now = Date.now();
    // The computer slept, or its clock was set: whoever woke it is here.
    if (slept(lastTick)) lastActive = now;
    lastTick = now;
    try {
      if (!rested && now - lastActive >= Math.min(MINUTE, tickMs)) {
        const { items } = await service.settings();
        const setting = (key: string) => items.find((s) => s.key === key)?.value;
        if (mine !== epoch) return;
        if (setting('reflection.enabled') === true && now - lastActive >= Number(setting('reflection.idleMinutes')) * MINUTE) {
          running = true;
          woke = false;
          await session(mine);
          if (mine !== epoch) return;
          rested = !woke;
          if (woke) lastActive = Date.now();
        }
      }
    } catch (error) {
      if (mine !== epoch) return;
      rested = true;
      // A service from before 1.5.0 will never have it.
      if ((error as { code?: number })?.code === ERROR_CODES.METHOD_NOT_FOUND) over = true;
    }
    running = false;
    out = null;
    lastTick = Date.now();
    if (!over) after(tickMs, () => { void tick(); });
  }

  after(tickMs, () => { void tick(); });
  return {
    active() {
      if (over) return;
      lastActive = Date.now();
      rested = false;
      if (!running) return;
      void interrupt('user_active');
      lastTick = lastActive;
      after(tickMs, () => { void tick(); });
    },
    stop: () => (stopping ??= (async () => {
      over = true;
      const given = interrupt('closing');
      // The vault may be gone already: closing must not wait for it.
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([given, new Promise<void>((resolve) => { limit = setTimeout(resolve, 1000); })]);
      clearTimeout(limit);
      onStop?.();
    })())
  };
}
