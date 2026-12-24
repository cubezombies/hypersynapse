import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { PROTOCOL_VERSION } from '@hypersynapse/protocol';
import { homeFolder } from './home.js';
import { eventOf, tell } from './hook.js';
import { startHub } from './hub.js';
import { connectHub, type HubClient } from './hubClient.js';
import { serveMcp } from './mcp.js';
import { NO_BROWSER, openMemoryWindow } from './memoryWindow.js';
import { EVERYWHERE } from './vaults.js';
import { setupPlan } from './setup.js';
import { findBrowser } from './window.js';

/** How this program is started again: as a hub, or as the service of a vault. */
export interface Self { command: string; args: string[]; version: string }

/** A tool waits this long for a hub, and this long for the hub's answer, before it goes on without memories. */
const FIND_MS = 2000;
const ANSWER_MS = 1000;
const WINDOW_MS = 4000;

const log = (line: string) => { process.stderr.write(`${line}\n`); };

/** Starts a hub that outlives the window that needed it first. It ends by itself when nobody uses it. */
export function launchHub(self: Self, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 }); // also its working folder, so that it holds no project folder in use
  const child = spawn(self.command, [...self.args, 'hub'], { cwd: home, env: { ...process.env, HYPERSYNAPSE_HOME: home }, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* whoever waits for the hub says that there is none */ });
  child.unref();
}

/** Opens the window in a program of its own, so that it stays when the tool is closed. Says what became of it. */
function launchWindow(self: Self, home: string, folder: string): Promise<string> {
  if (!findBrowser()) return Promise.resolve(NO_BROWSER);
  const child = spawn(self.command, [...self.args, 'window', '--home', home, '--project', folder], { cwd: home, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return new Promise((done) => {
    const failed = () => done('The memory window did not open.');
    child.on('error', failed);
    // It ends at once when it could not open, or when a window was open already and has come to the front.
    child.on('exit', (code) => (code ? failed() : done('The memory window is open.')));
    setTimeout(() => done('The memory window is opening.'), WINDOW_MS).unref();
  });
}

/** All of the standard input. */
async function input(): Promise<string> {
  let all = '';
  for await (const part of process.stdin.setEncoding('utf8')) all += part;
  return all;
}

interface Options { project?: string; remove?: boolean; yes?: boolean }

const COMMANDS: Record<string, (self: Self, home: string, args: string[], options: Options) => Promise<void>> = {
  /** A coding tool says what happened, as JSON on the standard input. Whatever goes wrong here must never get in the tool's way. */
  async hook(self, home, [tool]) {
    try {
      const event = eventOf(tool, JSON.parse((await input()).replace(/^\uFEFF/, '')), process.env);
      if (!event) return;
      // A request waits for the answer. The hub, once it was started, is there for the next one.
      const waits = event.does === 'request';
      const hub = await connectHub({ home, version: self.version, launch: () => launchHub(self, home), waitMs: waits ? FIND_MS : 15_000, timeoutMs: waits ? ANSWER_MS : 15_000 });
      const answer = await tell(hub, tool, event);
      hub.close();
      if (answer) await new Promise((done) => process.stdout.write(answer, done));
    } catch (error) { log(`hypersynapse: ${(error as Error).message}`); }
  },
  /** One tool window's connector: Model Context Protocol on the standard streams. */
  async connect(self, home) {
    let hub: Promise<HubClient> | undefined;
    const get = () => {
      hub ??= connectHub({ home, version: self.version, launch: () => launchHub(self, home) });
      hub.catch(() => { hub = undefined; }); // the next call tries again
      return hub;
    };
    const folder = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    // So that the first request does not have to wait for the hub and the two vaults it looks into.
    void get().then(async (h) => {
      const { id, excluded } = await h.project(folder);
      await Promise.all((excluded ? [EVERYWHERE] : [id, EVERYWHERE]).map((vault) => h.of(vault).call('hello', { clientProtocol: PROTOCOL_VERSION })));
    }).catch(() => {});
    await serveMcp({ input: process.stdin, output: process.stdout, folder, hub: get, openWindow: (at) => launchWindow(self, home, at), version: self.version });
  },
  /** The window in which the user sees and corrects what is remembered. */
  async window(self, home, _args, { project }) {
    const hub = await connectHub({ home, version: self.version, launch: () => launchHub(self, home) });
    const window = await openMemoryWindow({ home, hub, folder: project && resolve(project), flags: process.env.HYPERSYNAPSE_BROWSER_FLAGS?.split(' ').filter(Boolean), onLog: log });
    await window?.closed;
    hub.close();
  },
  /** Connects a coding tool, or takes it out again. The memories stay. */
  async setup(self, home, [tool], { remove, yes }) {
    const plan = setupPlan(tool, { self, home, remove });
    const say = (text: string) => { process.stdout.write(`${text}\n`); };
    say(`This will:\n${plan.changes.map((c) => `- ${c}`).join('\n')}\n${remove ? `Your memories in ${home} stay.` : `Your memories are kept in ${home}.`}`);
    if (!yes) {
      if (!process.stdin.isTTY) throw new Error('nothing was changed: say --yes to go on');
      const lines = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await lines.question('Go on? (y/n) ');
      lines.close();
      if (!/^y(es)?$/i.test(answer.trim())) return say('Nothing was changed.');
    }
    await plan.run();
    say(`Done. ${plan.then}`);
  },
  /** Owns the vaults of all windows. Started by them. */
  async hub(self, home) {
    const hub = await startHub({ home, version: self.version, command: self.command, args: self.args, idleMs: Number(process.env.HYPERSYNAPSE_HUB_IDLE_MS) || undefined, onLog: log });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void hub?.close());
    await hub?.closed;
  }
};

export const isCommand = (name: string | undefined): name is string => name !== undefined && Object.hasOwn(COMMANDS, name);

export async function runCommand(name: string, self: Self): Promise<never> {
  try {
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { home: { type: 'string' }, project: { type: 'string' }, remove: { type: 'boolean' }, yes: { type: 'boolean' } } });
    await COMMANDS[name](self, values.home ? resolve(values.home) : homeFolder(), positionals, values);
    process.exit(0);
  } catch (error) {
    log(`hypersynapse ${name}: ${(error as Error).message}`);
    process.exit(1);
  }
}
