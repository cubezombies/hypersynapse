import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { homeFolder } from './home.js';
import { eventOf, tell } from './hook.js';
import { startHub } from './hub.js';
import { connectHub, type HubClient } from './hubClient.js';
import { serveMcp } from './mcp.js';

/** How this program is started again: as a hub, or as the service of a vault. */
export interface Self { command: string; args: string[]; version: string }

const log = (line: string) => { process.stderr.write(`${line}\n`); };

/** Starts a hub that outlives the window that needed it first. It ends by itself when nobody uses it. */
export function launchHub(self: Self, home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 }); // also its working folder, so that it holds no project folder in use
  const child = spawn(self.command, [...self.args, 'hub'], { cwd: home, env: { ...process.env, HYPERSYNAPSE_HOME: home }, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => { /* whoever waits for the hub says that there is none */ });
  child.unref();
}

/** All of the standard input. */
async function input(): Promise<string> {
  let all = '';
  for await (const part of process.stdin.setEncoding('utf8')) all += part;
  return all;
}

const COMMANDS: Record<string, (self: Self, home: string, args: string[]) => Promise<void>> = {
  /** A coding tool says what happened, as JSON on the standard input. Whatever goes wrong here must never get in the tool's way. */
  async hook(self, home, [tool]) {
    try {
      const event = eventOf(tool, JSON.parse((await input()).replace(/^\uFEFF/, '')), process.env);
      if (!event) return;
      // A request waits for the answer. The hub, once it was started, is there for the next one.
      const hub = await connectHub({ home, launch: () => launchHub(self, home), waitMs: event.does === 'request' ? 6000 : 15_000, timeoutMs: event.does === 'request' ? 7000 : 15_000 });
      const answer = await tell(hub, tool, event);
      hub.close();
      if (answer) await new Promise((done) => process.stdout.write(answer, done));
    } catch (error) { log(`hypersynapse: ${(error as Error).message}`); }
  },
  /** One tool window's connector: Model Context Protocol on the standard streams. */
  async connect(self, home) {
    let hub: Promise<HubClient> | undefined;
    const get = () => {
      hub ??= connectHub({ home, launch: () => launchHub(self, home) });
      hub.catch(() => { hub = undefined; }); // the next call tries again
      return hub;
    };
    void get().catch(() => {}); // so that the first request does not have to wait for it
    await serveMcp({ input: process.stdin, output: process.stdout, folder: process.env.CLAUDE_PROJECT_DIR || process.cwd(), hub: get, version: self.version });
  },
  /** Owns the vaults of all windows. Started by them. */
  async hub(self, home) {
    const hub = await startHub({ home, command: self.command, args: self.args, idleMs: Number(process.env.HYPERSYNAPSE_HUB_IDLE_MS) || undefined, onLog: log });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void hub?.close());
    await hub?.closed;
  }
};

export const isCommand = (name: string | undefined): name is string => name !== undefined && Object.hasOwn(COMMANDS, name);

export async function runCommand(name: string, self: Self): Promise<never> {
  try {
    const { values, positionals } = parseArgs({ args: process.argv.slice(3), allowPositionals: true, options: { home: { type: 'string' } } });
    await COMMANDS[name](self, values.home ? resolve(values.home) : homeFolder(), positionals);
    process.exit(0);
  } catch (error) {
    log(`hypersynapse ${name}: ${(error as Error).message}`);
    process.exit(1);
  }
}
