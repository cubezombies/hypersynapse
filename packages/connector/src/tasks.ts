import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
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
  /** The file or folder it was about. */
  file?: string;
  /** The folder it ran in, if the tool says so. */
  cwd?: string;
}

/** Commands whose output is somebody else's text, so an error in it is not theirs. */
const READS = /^(cat|bat|type|get-content|gc|head|tail|less|more|sed|awk|grep|egrep|fgrep|rg|ag|findstr|select-string|sls|strings|jq|gh|journalctl|docker (compose )?logs|kubectl logs|git (grep|log|show|diff|blame|stash show))(\.exe)?(\s|$)/i;
/** Commands that say "no" by ending with 1. */
const ASKS = /^(grep|egrep|fgrep|rg|ag|findstr|select-string|sls|diff|cmp|test|\[|\[\[|which|where|command -v|pgrep|git (grep|diff|merge-base|show-ref|check-ignore|rev-parse|ls-files))(\.exe)?(\s|$)/i;
/** The shell's, or a program's own, words for something that went wrong, at the start of a line. */
const HIDDEN: Array<[RegExp, always?: true]> = [
  [/^(\/?[\w./-]*sh(\.exe)?: |[\w./-]+: )(line \d+: )?.{0,200}(command not found|No such file or directory|Permission denied)\s*$/m],
  [/^.{0,200}The term '.+' is not recognized/m, true],
  [/^'.+' is not recognized as an internal or external command/m, true],
  [/^Traceback \(most recent call last\):/m],
  [/^(fatal|error(\[\w+\])?): \S/m],
  [/^npm (ERR!|error) /m],
  [/^\S+(\(\d+,\d+\)|:\d+:\d+)( -|:) error TS\d+/m]
];
const TESTS_RAN = /^\s*(FAIL|FAILED|not ok|--- FAIL)\b|test result: FAILED|\b[1-9]\d* (tests? )?(failed|failing|failures?)\b/m;
const TESTING = /\b(v?i?tests?|jest|spec|mocha|rspec|ctest|nextest)\b|Tests?:?\s|\bpass(ed|ing)\b/i;

/** Without what stands before the program that does the work, and without git's own options. */
const program = (command: string) => command.trim()
  .replace(/^[({\s]*((\w+=\S*|sudo|time|env|nice|timeout(\s+-\S+)*\s+[\d.]+[smhd]?)\s+)*/, '')
  .replace(/^git(\s+(--no-pager|--git-dir=\S+|--work-tree=\S+|-[Cc]\s+("[^"]*"|'[^']*'|\S+)))+/, 'git');

/** What went wrong, or null: not everything that ends badly is a slip. */
export function slipOf(r: ToolResult): string | null {
  if (r.interrupted || r.denied) return null;
  if (r.command === undefined) return r.failed ? r.output || 'failed' : null;
  const output = r.output.slice(0, 200_000);
  // Many a test is written to fail first.
  if (TESTS_RAN.test(output) && TESTING.test(`${r.command}\n${output}`)) return null;
  // Good enough: quotes are only looked at for what separates commands.
  const line = r.command.replace(/"(\\.|[^"\\])*"|'[^']*'/g, (q) => q.replace(/[;&|\n]/g, ' ')).trim();
  const pipes = (text: string) => text.split(/&&|\|\||;|\n/).filter((p) => p.trim()).map((p) => p.split('|').map(program));
  if (r.failed) {
    const [said, code] = /^(?:Exit|Error: Exit) code:? (\d+)/i.exec(output) ?? ['', '1'];
    if (code !== '1') return output;
    // A pipe ends as its last command does. Of commands joined by && any may have said no, and then the rest says nothing.
    const chain = pipes(line.split(/;|\n/).filter((p) => p.trim()).at(-1) ?? '').map((p) => ASKS.test(p.at(-1)!));
    return chain.at(-1) || (!output.slice(said.length).trim() && chain.includes(true)) ? null : output || 'failed';
  }
  if (pipes(line).some(([first]) => READS.test(first))) return null;
  // Only where a later command hides how an earlier one ended: otherwise the program itself says that all is well.
  const hides = /[|;\n]/.test(line);
  for (const [pattern, always] of HIDDEN) {
    const hit = (always || hides) && pattern.exec(output);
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
  /** Tells it from the next one in the same window. */
  mark?: string;
}

export interface TaskLogOptions {
  home: string;
  write: (folder: string, record: TaskRecord, recalls: Given[]) => Promise<void>;
  /** Whether a folder's work may be kept at all. */
  allowed?: (folder: string) => boolean;
  /** Whether one of these paths, there or not, lies in a project that is left out. */
  leftOut?: (paths: Iterable<string>) => boolean;
  now?: () => number;
  onLog?: (line: string) => void;
}

/** Work that nobody continued is over after this long: a build can take hours, and a question can stay open over lunch. */
const PAUSE_MS = 12 * 3600_000;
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

/** The paths a command could mean: each of its words, in each folder it goes to. */
function* paths(command: string, from: string): Generator<string> {
  const folders = [from];
  let goes = false;
  for (const [, a, b, c] of [...command.slice(0, 20_000).matchAll(/"([^"]*)"|'([^']*)'|([^\s;&|()<>"'`]+)/g)].slice(0, 1000)) {
    const word = (a ?? b ?? c).replace(/^~(?=[\\/]|$)/, homedir()).replace(/^\/([a-z])(?=\/|$)/i, (all, drive) => (process.platform === 'win32' ? `${drive}:/` : all));
    if (/^(cd|chdir|pushd|sl|set-location|-C)$/i.test(word)) { goes = true; continue; }
    if (goes && /^(-\w*|\/d)$/i.test(word)) continue;
    for (const f of folders.slice(-5)) yield resolve(f, word.replace(/^-[\w-]*=/, ''));
    if (goes) folders.push(resolve(folders.at(-1)!, word));
    goes = false;
  }
}

/** Follows what happens in every window, from request to request, and records each one that had work in it. Kept in files, so a hub that is killed forgets nothing. */
export function taskLog(opts: TaskLogOptions) {
  const { home, write, allowed = () => true, leftOut = () => false, now = Date.now, onLog } = opts;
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

    /** The same for a caller that only knows the folder its window was opened in. When windows there work in different projects, it is not guessed. */
    follow(folder: string): string {
      if (rootOf(folder)) return folder;
      const there = new Set([...open.values()].filter((t) => t.folder === folder).map(folderOf));
      return there.size === 1 ? [...there][0] : folder;
    },

    /**
     * The user asked for something. That ends what was asked before: `done` once that is recorded. `given` adds what was found for
     * the request when it is there; work may have begun by then.
     */
    request(p: At & { text: string }): { done: Promise<void>; given(recalls: Given[], waiting?: string): void } {
      const [key, before] = [keyOf(p), get(p)];
      const roots = before && before.folder === p.folder && Object.keys(before.roots).length ? { [folderOf(before)]: 1 } : {};
      const done = finish(key);
      const t: Task = {
        session: p.session, client: p.client, folder: p.folder, text: clean(p.text, 2000), last: now(), recalls: [],
        steps: 0, slips: 0, failed: [], worked: [], afterSlip: null, stopped: false, seen: [], roots, mark: randomUUID()
      };
      if (allowed(folderOf(t))) save(key, t);
      return {
        done,
        given(recalls, waiting) {
          const still = open.get(key);
          if (still && still.mark === t.mark) save(key, { ...still, recalls, waiting });
        }
      };
    },

    /** A tool has done its work, or not. Answers with the memories that waited for this, once. */
    async result(p: At & ToolResult): Promise<string> {
      const t = OWN.test(p.tool) ? undefined : get(p);
      if (!t || (p.id && t.seen.includes(p.id))) return '';
      const from = p.cwd && isAbsolute(p.cwd) ? p.cwd : t.folder;
      const [file, to] = [p.file ? resolve(from, p.file) : undefined, goesTo(p.command)];
      if ([from, file, to].some((x) => x && !allowed(x))) return '';
      if (leftOut(paths(p.command ?? '', from))) return '';
      const root = rootOf(file ?? to ?? from);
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
