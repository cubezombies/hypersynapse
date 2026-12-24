import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { grokSettings, shellCommand } from '../src/grok.js';

test('a command with blanks and quotes reaches the program whole, with its input', () => {
  const args = [process.execPath, '-e', 'let all = ""; process.stdin.on("data", (d) => { all += d; }).on("end", () => console.log(JSON.stringify([process.argv[1], all.trim()])))', "it's here"];
  // PowerShell 5 takes double quotes out of arguments, so none are used there, as none are in a path.
  if (process.platform === 'win32') args[2] = args[2].replaceAll('"', '`');
  const command = shellCommand(args);
  const out = process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-Command', `$input | ${command}`], { input: 'hello', encoding: 'utf8' })
    : execFileSync('sh', ['-c', command], { input: 'hello', encoding: 'utf8' });
  expect(JSON.parse(out)).toEqual(["it's here", 'hello']);
});

test('one memory server for both, hooks for each', () => {
  const s = grokSettings({ command: 'F:\\a b\\hs.exe', args: [], version: '1' }, 'F:\\home');
  expect(s.servers).toEqual({ hypersynapse: { command: 'F:\\a b\\hs.exe', args: ['connect', '--home', 'F:\\home'] } });
  expect(Object.keys(s.desktopHooks)).toContain('postToolUse');
  expect(s.terminalHooks.hooks.UserPromptSubmit[0].hooks[0].command).toBe('"F:/a b/hs.exe" "hook" "grok-terminal" "--home" "F:/home"');
});
