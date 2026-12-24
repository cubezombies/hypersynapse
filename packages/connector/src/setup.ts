import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PLUGIN, claudeCodeFiles } from './claudeCode.js';
import type { Self } from './commands.js';
import { grokSettings } from './grok.js';
import { opencodePlugin } from './opencode.js';

type Json = Record<string, any>;
type Env = Record<string, string | undefined>;

export interface SetupOptions {
  self: Self;
  /** Where the memories lie. */
  home: string;
  remove?: boolean;
  env?: Env;
  user?: string;
}

/** What setting a tool up, or taking it out again, will do. Nothing is done before `run`. */
export interface Plan {
  changes: string[];
  run(): Promise<void>;
  /** For the user, afterwards. */
  then: string;
}

/** The first that starts a hook's program with its arguments. */
const OLDEST_CLAUDE = '2.1.139';

/** Writes a file at one go, through a link if it is one. */
function write(path: string, text: string): void {
  let file = path;
  try { file = realpathSync(path); } catch { /* a new one */ }
  mkdirSync(dirname(file), { recursive: true });
  // Such a file may hold keys: whoever could not read it before cannot do so now.
  let mode = 0o644;
  try { mode = statSync(file).mode & 0o777; } catch { /* a new one */ }
  rmSync(`${file}.hypersynapse-new`, { force: true });
  writeFileSync(`${file}.hypersynapse-new`, text, { mode });
  renameSync(`${file}.hypersynapse-new`, file);
}

/** A tool's own settings, of which only our entries are touched. */
function settingsFile(path: string) {
  const there = existsSync(path);
  const text = there ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '') : '';
  let content: Json = {};
  if (text.trim()) {
    try { content = JSON.parse(text); } catch { throw new Error(`${path} cannot be read as JSON, so nothing was changed. Put it right, then try again.`); }
  }
  const odd = () => new Error(`${path} does not hold what was expected, so nothing was changed.`);
  const object = (x: unknown): Json => { if (typeof x !== 'object' || x === null || Array.isArray(x)) throw odd(); return x; };
  object(content);
  return { there, content, odd, part: (name: string) => object(content[name] ?? {}), save: (next: Json) => write(path, `${JSON.stringify(next, null, 2)}\n`) };
}

/** An installed Claude Code: the one on the PATH, or the one its editor extension brings along. */
export function findClaude(env: Env, user: string): string | null {
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const path = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '';
  const places = [...path.split(delimiter).filter(Boolean), join(user, '.local', 'bin')].flatMap((p) => names.map((n) => join(p, n)));
  const extensions = join(user, '.vscode', 'extensions');
  let mine: string[] = [];
  try { mine = readdirSync(extensions).filter((n) => n.startsWith('anthropic.claude-code-')).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })); } catch { /* no such editor */ }
  return [...places, ...mine.map((n) => join(extensions, n, 'resources', 'native-binary', names[0]))].find((p) => existsSync(p)) ?? null;
}

const runTool = (command: string, args: string[], env: Env) => new Promise<{ ok: boolean; said: string }>((done) => {
  // A .cmd only starts through the shell, which takes the words as they are.
  const shell = command.endsWith('.cmd');
  const child = spawn(shell ? `"${command}"` : command, shell ? args.map((a) => `"${a}"`) : args, { env, shell, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let said = '';
  for (const s of [child.stdout, child.stderr]) s!.setEncoding('utf8').on('data', (d) => { said += d; });
  child.on('error', (e) => done({ ok: false, said: e.message }));
  child.on('close', (code) => done({ ok: code === 0, said: said.trim() }));
});

function claudeCode({ self, home, remove, env = process.env, user = homedir() }: SetupOptions): Plan {
  const place = join(home, 'claude-code');
  const claude = findClaude(env, user);
  const id = `${PLUGIN}@${PLUGIN}`;
  const out = [['plugin', 'uninstall', id], ['plugin', 'marketplace', 'remove', PLUGIN]];
  const put = [['plugin', 'marketplace', 'add', place], ['plugin', 'install', id]];
  const typed = (list: string[][]) => list.map((c) => `/${c.join(' ')}`).join('\n  ');
  if (remove) {
    return {
      changes: [...(claude ? [`take the plugin ${PLUGIN} out of Claude Code (${claude})`] : []), `delete ${place}`],
      async run() {
        if (claude) {
          const { ok, said } = await runTool(claude, out[0], env);
          if (!ok && !/not (installed|found)/i.test(said)) throw new Error(`Claude Code did not let go of the plugin, so its files stay: ${said.slice(-500)}`);
          await runTool(claude, out[1], env);
        }
        rmSync(place, { recursive: true, force: true });
      },
      then: claude ? 'Windows of Claude Code that are open keep it until they are closed.' : `Claude Code was not found. Type this in it:\n  ${typed(out)}`
    };
  }
  return {
    changes: [`write the plugin to ${place}`, ...(claude ? [`add it to Claude Code (${claude}) for this user`] : [])],
    async run() {
      if (claude) {
        const { said } = await runTool(claude, ['--version'], env);
        const version = /\d+\.\d+\.\d+/.exec(said)?.[0];
        if (version && version.localeCompare(OLDEST_CLAUDE, 'en', { numeric: true }) < 0) throw new Error(`Claude Code ${version} is too old for the plugin: it needs ${OLDEST_CLAUDE} or later. Nothing was changed.`);
      }
      rmSync(place, { recursive: true, force: true });
      for (const [path, text] of Object.entries(claudeCodeFiles(self, home))) write(join(place, path), text);
      if (!claude) return;
      // An older one goes first: Claude Code keeps a copy, and takes no new one for the same version.
      for (const args of out) await runTool(claude, args, env);
      for (const args of put) {
        const { ok, said } = await runTool(claude, args, env);
        if (!ok) throw new Error(`Claude Code did not take the plugin: ${said.slice(-500)}`);
      }
    },
    then: claude ? 'It works in every window of Claude Code opened from now on.' : `Claude Code was not found. It needs version ${OLDEST_CLAUDE} or later. Type this in it:\n  ${typed(put)}`
  };
}

function opencode({ self, home, remove, env = process.env, user = homedir() }: SetupOptions): Plan {
  const file = join(env.XDG_CONFIG_HOME || join(user, '.config'), 'opencode', 'plugins', 'hypersynapse.js');
  return remove
    ? { changes: [`delete ${file}`], run: async () => { rmSync(file, { force: true }); }, then: 'Start opencode again: until then it keeps the plugin.' }
    : { changes: [`write the plugin ${file}`], run: async () => { write(file, opencodePlugin(self, home)); }, then: 'It works from the next start of opencode 2. Older versions of opencode do not know this kind of plugin.' };
}

function grok({ self, home, remove, user = homedir() }: SetupOptions): Plan {
  const [servers, hooks, own] = [join(user, '.cursor', 'mcp.json'), join(user, '.cursor', 'hooks.json'), join(user, '.grok', 'hooks', 'hypersynapse.json')];
  const ours = grokSettings(self, home);
  const [a, b] = [settingsFile(servers), settingsFile(hooks)];
  // Also one an older or moved program has written.
  const isOurs = (h: any) => typeof h?.command === 'string' && /'hook' 'grok' .*'--home'/.test(h.command);
  const events: Json = {};
  for (const [event, list] of Object.entries(b.part('hooks'))) {
    if (!Array.isArray(list)) throw b.odd();
    const others = list.filter((h) => !isOurs(h));
    if (others.length || !list.length) events[event] = others;
  }
  if (!remove) for (const [event, list] of Object.entries(ours.desktopHooks)) events[event] = [...(events[event] ?? []), ...list];
  const { hypersynapse: _, ...otherServers } = a.part('mcpServers');
  const what = remove ? 'take our entries out of' : 'add our entries to';
  return {
    changes: [...(remove && !a.there ? [] : [`${what} ${servers}`]), ...(remove && !b.there ? [] : [`${what} ${hooks}`]), `${remove ? 'delete' : 'write'} ${own}`],
    async run() {
      if (!remove || a.there) a.save({ ...a.content, mcpServers: remove ? otherServers : { ...otherServers, ...ours.servers } });
      if (!remove || b.there) b.save({ version: 1, ...b.content, hooks: events });
      if (remove) rmSync(own, { force: true }); else write(own, `${JSON.stringify(ours.terminalHooks, null, 2)}\n`);
    },
    then: remove ? 'Start Grok Build again: until then it keeps them.' : 'It works from the next start of Grok Build. This was made from its documentation and not yet tried with every version of it.'
  };
}

const TOOLS: Record<string, (opts: SetupOptions) => Plan> = { 'claude-code': claudeCode, opencode, grok };

export function setupPlan(tool: string | undefined, opts: SetupOptions): Plan {
  if (!tool || !Object.hasOwn(TOOLS, tool)) throw new Error(`name the tool to set up: ${Object.keys(TOOLS).join(', ')}`);
  return TOOLS[tool](opts);
}
