import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { hideSecrets, type ParamsOf } from '@hypersynapse/protocol';
import { rootOf } from './projects.js';

export interface ToolResult {
  /** The tool's name for this use of a tool, so that one reported twice counts once. */
  id?: string;
  tool: string;
  /** The command line, for a tool that runs one. */
  command?: string;
  output: string;
  failed: boolean;
  /** The user stopped it. */
  interrupted?: boolean;
  /** The user, or a rule of theirs, did not allow it. */
  denied?: boolean;
  /** The file it was about. */
  file?: string;
}

/** Commands whose output is somebody else's text, so an error in it is not theirs. */
const READS = /^(cat|bat|type|get-content|gc|head|tail|less|more|sed|awk|grep|egrep|fgrep|rg|ag|findstr|select-string|sls|strings|jq|gh|journalctl|docker (compose )?logs|kubectl logs|git (grep|log|show|diff|blame|stash show))(\.exe)?(\s|$)/i;
/** Commands that say "no" by ending with 1. */
const ASKS = /^(grep|egrep|fgrep|rg|ag|findstr|diff|cmp|test|\[|\[\[|which|where|command -v|pgrep|git (grep|diff|merge-base|show-ref|check-ignore|rev-parse|ls-files))(\.exe)?(\s|$)/i;
/** The shell's, or a program's own, words for something that went wrong, at the start of a line. */
const HIDDEN = [
  /^(\/?[\w./-]*sh(\.exe)?: |[\w./-]+: )(line \d+: )?.{0,200}(command not found|No such file or directory|Permission denied)\s*$/m,
  /^.{0,200}The term '.+' is not recognized/m,
  /^'.+' is not recognized as an internal or external command/m,
  /^Traceback \(most recent call last\):/m,
  /^(fatal|error(\[\w+\])?): \S/m,
  /^npm (ERR!|error) /m,
  /^\S+(\(\d+,\d+\)|:\d+:\d+)( -|:) error TS\d+/m
];
const TESTS_RAN = /^\s*(FAIL|FAILED|not ok|--- FAIL)\b|test result: FAILED|\b[1-9]\d* (tests? )?(failed|failing|failures?)\b/m;
const TESTING = /\b(v?i?tests?|jest|spec|mocha|rspec|ctest|nextest)\b|Tests?:?\s|\bpass(ed|ing)\b/i;

/** The single commands of a command line, without what they are piped into. Good enough: quotes are only looked at for `;`. */
const parts = (command: string) => command
  .replace(/"(\\.|[^"\\])*"|'[^']*'/g, (q) => q.replace(/[;&|\n]/g, ' '))
  .split(/&&|\|\||;|\n/)
  .map((p) => p.split('|')[0].trim().replace(/^(\w+=\S*\s+|sudo\s+|time\s+)+/, ''))
  .filter(Boolean);

/** What went wrong, or null: not everything that ends badly is a slip. */
export function slipOf(r: ToolResult): string | null {
  if (r.interrupted || r.denied) return null;
  if (r.command === undefined) return r.failed ? r.output || 'failed' : null;
  const [output, commands] = [r.output.slice(0, 200_000), parts(r.command)];
  // Many a test is written to fail first.
  if (TESTS_RAN.test(output) && TESTING.test(`${r.command}\n${output}`)) return null;
  if (r.failed) {
    const code = /^(?:Exit|Error: Exit) code:? (\d+)/i.exec(output)?.[1] ?? '1';
    return code === '1' && ASKS.test(commands.at(-1) ?? '') ? null : output || 'failed';
  }
  if (commands.some((c) => READS.test(c))) return null;
  for (const pattern of HIDDEN) {
    const hit = pattern.exec(output);
    if (hit) return output.slice(hit.index);
  }
  return null;
}

export interface At { session: string; client: string; folder: string }
export interface Given { vault: string; recallId: string }
export type TaskRecord = Omit<ParamsOf<'memory.writeExperience'>, 'recallIds'>;

interface Task extends At {
  text: string;
  last: number;
  recalls: Given[];
  steps: number;
  slips: number;
  failed: Array<{ tried: string; why: string }>;
  /** What went well right after a slip, with the same tool. */
  worked: string[];
  afterSlip: string | null;
  stopped: boolean;
  seen: string[];
  /** Memories the tool can only take with a result. */
  waiting?: string;
  /** How often each repository was worked in, when the window was opened outside of one. */
  roots: Record<string, number>;
}

export interface TaskLogOptions {
  home: string;
  write: (folder: string, record: TaskRecord, recalls: Given[]) => Promise<void>;
  /** Whether a folder's work may be kept at all. */
  allowed?: (folder: string) => boolean;
  now?: () => number;
  onLog?: (line: string) => void;
}

/** Work that nobody continued is over after this long. */
const PAUSE_MS = 30 * 60_000;
/** What could not be recorded by then never will be. */
const GIVE_UP_MS = 7 * 24 * 3600_000;
const MOST = 10;
/** The memory's own tools are no work. */
const OWN = /hypersynapse/i;

const cut = (text: string, max: number) => {
  if (text.length <= max) return text;
  const half = Math.floor((max - 3) / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`.slice(0, max);
};
/** Without halves of a character, which the cuts can leave. */
const whole = (text: string) => text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
/** Hidden first and cut then: half a password is not recognised any more. */
const clean = (text: string, max: number) => whole(cut(hideSecrets(cut(text, 20_000)).trim(), max));
const what = (r: ToolResult) => clean(r.command ?? [r.tool, r.file].filter(Boolean).join(' '), 500);

/** The folder a command goes to first, if it says so. */
const goesTo = (command = '') => {
  const m = /(?:^|[;&\n]\s*)(?:cd|pushd|Set-Location|git -C)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/i.exec(command);
  const to = (m?.[1] ?? m?.[2] ?? m?.[3])?.replace(/^\/([a-z])(?=\/)/i, (all, drive) => (process.platform === 'win32' ? `${drive}:` : all));
  return to && isAbsolute(to) ? to : undefined;
};

/** Follows what happens in every window, from request to request, and records each one that had work in it. Kept in files, so a hub that is killed forgets nothing. */
export function taskLog(opts: TaskLogOptions) {
  const { home, write, allowed = () => true, now = Date.now, onLog } = opts;
  const dir = join(home, 'sessions');
  const open = new Map<string, Task>();
  const recording = new Map<string, Promise<void>>();
  let turn = 0;

  const keyOf = (at: At) => createHash('sha256').update(`${at.client}\0${at.session}`).digest('hex').slice(0, 32);
  const fileOf = (key: string) => join(dir, `${key}.json`);
  const folderOf = (t: Task) => Object.entries(t.roots).sort(([, a], [, b]) => b - a)[0]?.[0] ?? t.folder;
  const drop = (file: string) => rmSync(file, { force: true });

  function read(file: string): Task | undefined {
    try {
      const t = JSON.parse(readFileSync(file, 'utf8')) as Task;
      if (typeof t.text === 'string' && typeof t.last === 'number' && Array.isArray(t.failed) && t.roots) return t;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    }
    onLog?.('[hub] a damaged note about a task was dropped');
    drop(file);
    return undefined;
  }
  function save(key: string, t: Task): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${fileOf(key)}.new`, JSON.stringify(t), { mode: 0o600 });
    renameSync(`${fileOf(key)}.new`, fileOf(key));
    open.set(key, t);
  }
  const get = (at: At) => {
    const key = keyOf(at);
    const t = open.get(key) ?? read(fileOf(key));
    if (t) open.set(key, t);
    return t;
  };

  function recordOf(t: Task): TaskRecord {
    const slips = t.slips === 1 ? '1 slip' : `${t.slips} slips`;
    return {
      situation: t.text || '(no text)',
      approach: `With ${t.client}: ${t.steps} ${t.steps === 1 ? 'step' : 'steps'}, ${slips}.`,
      outcome: t.stopped ? 'partial' : 'success',
      slips: t.slips,
      ...(t.failed.length && { failed: t.failed }),
      ...(t.worked.length && { worked: t.worked.map((w) => `- ${w}`).join('\n').slice(0, 4000) }),
      tags: ['task', t.client]
    };
  }

  /** Records what lies in a finished task's file. It stays there until that is done. */
  function record(file: string): Promise<void> {
    const running = recording.get(file);
    if (running) return running;
    const t = read(file);
    if (!t) return Promise.resolve();
    const done = write(folderOf(t), recordOf(t), t.recalls).then(() => drop(file), (error) => {
      onLog?.(`[hub] a task could not be recorded: ${(error as Error).message}`);
      if (now() - t.last > GIVE_UP_MS) drop(file);
    }).finally(() => recording.delete(file));
    recording.set(file, done);
    return done;
  }

  /** The window's task is over. */
  function finish(key: string): Promise<void> {
    const t = open.get(key) ?? read(fileOf(key));
    open.delete(key);
    if (!t) return Promise.resolve();
    if (!t.steps || !allowed(folderOf(t))) { drop(fileOf(key)); return Promise.resolve(); }
    const file = join(dir, `${key}-${now()}-${turn += 1}.done`);
    renameSync(fileOf(key), file);
    return record(file);
  }

  return {
    /** Where the window's work is done: its folder, or the repository it works in when that folder is in none. */
    folder: (at: At): string => { const t = get(at); return t ? folderOf(t) : at.folder; },

    /** The same for a caller that only knows the folder its window was opened in: the window used last there. */
    follow(folder: string): string {
      if (rootOf(folder)) return folder;
      const there = [...open.values()].filter((t) => t.folder === folder).sort((a, b) => b.last - a.last)[0];
      return there ? folderOf(there) : folder;
    },

    /** The user asked for something. That ends what was asked before. */
    async request(p: At & { text: string; recalls?: Given[]; waiting?: string }): Promise<void> {
      const [key, before] = [keyOf(p), get(p)];
      const roots = before && before.folder === p.folder && Object.keys(before.roots).length ? { [folderOf(before)]: 1 } : {};
      const done = finish(key);
      const t: Task = {
        session: p.session, client: p.client, folder: p.folder, text: clean(p.text, 2000), last: now(), recalls: p.recalls ?? [],
        steps: 0, slips: 0, failed: [], worked: [], afterSlip: null, stopped: false, seen: [], waiting: p.waiting, roots
      };
      if (allowed(folderOf(t))) save(key, t);
      await done;
    },

    /** A tool has done its work, or not. Answers with the memories that waited for this, once. */
    async result(p: At & ToolResult): Promise<string> {
      const t = OWN.test(p.tool) ? undefined : get(p);
      if (!t || (p.id && t.seen.includes(p.id))) return '';
      const place = p.file && isAbsolute(p.file) ? dirname(p.file) : goesTo(p.command);
      const root = place ? rootOf(place) : null;
      if (root && !allowed(root)) return '';
      if (root && !rootOf(t.folder)) t.roots[root] = (t.roots[root] ?? 0) + 1;
      if (p.id) t.seen = [...t.seen.slice(-99), p.id];
      t.last = now();
      t.stopped = !!p.interrupted;
      t.steps += 1;
      const slip = slipOf(p);
      if (slip) {
        t.slips += 1;
        t.afterSlip = p.tool;
        if (t.failed.length < MOST) t.failed.push({ tried: what(p) || p.tool, why: clean(slip, 600) });
      } else if (t.afterSlip === p.tool && !p.failed) {
        t.afterSlip = null;
        if (t.worked.length < MOST) t.worked.push(what(p));
      }
      const { waiting = '' } = t;
      delete t.waiting;
      save(keyOf(p), t);
      return waiting;
    },

    /** The user, or an error of the tool itself, stopped the work. It may still go on. */
    async stopped(at: At): Promise<void> {
      const t = get(at);
      if (t) save(keyOf(at), { ...t, stopped: true, last: now() });
    },

    /** The window was closed. */
    end: (at: At): Promise<void> => finish(keyOf(at)),

    /** Records what nobody continued, and what an earlier hub could not. */
    async sweep(): Promise<void> {
      let files: string[];
      try { files = readdirSync(dir); } catch { return; }
      await Promise.all(files.map((name) => {
        if (name.endsWith('.done')) return record(join(dir, name));
        if (!name.endsWith('.json')) return undefined;
        const key = name.slice(0, -5);
        const t = open.get(key) ?? read(join(dir, name));
        return t && now() - t.last > PAUSE_MS ? finish(key) : undefined;
      }));
    }
  };
}
