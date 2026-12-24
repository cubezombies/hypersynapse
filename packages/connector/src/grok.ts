import type { Self } from './commands.js';

type Json = Record<string, any>;

/** For the shell the desktop app runs hooks in: PowerShell on Windows, a POSIX shell elsewhere. */
export function shellCommand(args: string[], windows = process.platform === 'win32'): string {
  return windows ? `& ${args.map((a) => `'${a.replaceAll("'", "''")}'`).join(' ')}` : args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(' ');
}
/** The terminal does not say which shell it uses: this form works in cmd and in POSIX shells. */
const plainCommand = (args: string[]) => args.map((a) => `"${a.replaceAll('\\', '/')}"`).join(' ');

/**
 * What Grok Build needs, by surface. The desktop app and the terminal both read the desktop app's memory servers;
 * hooks each has its own, and a hook of the desktop app that the terminal runs, too, says nothing.
 */
export function grokSettings(self: Self, home: string): { servers: Json; desktopHooks: Json; terminalHooks: Json } {
  const all = (...args: string[]) => [self.command, ...self.args, ...args, '--home', home];
  const [command, ...args] = all('connect');
  const desktop = (more: Json = {}) => [{ command: shellCommand(all('hook', 'grok')), timeout: 10, ...more }];
  const terminal = [{ hooks: [{ type: 'command', command: plainCommand(all('hook', 'grok-terminal')), timeout: 10 }] }];
  return {
    servers: { hypersynapse: { command, args } },
    desktopHooks: Object.fromEntries(['beforeSubmitPrompt', 'postToolUse', 'postToolUseFailure', 'stop', 'sessionEnd'].map((e) => [e, desktop()])),
    terminalHooks: { hooks: Object.fromEntries(['UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'StopFailure', 'SessionEnd'].map((e) => [e, terminal])) }
  };
}
