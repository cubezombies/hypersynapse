import { expect, test } from 'vitest';
import { eventOf } from '../src/hook.js';

const base = { session_id: 's1', cwd: '/shop/src', transcript_path: 'x' };
const at = { session: 's1', client: 'claude-code', folder: '/shop' };
const read = (e: object) => eventOf('claude-code', { ...base, ...e }, { CLAUDE_PROJECT_DIR: '/shop' });

test('a request', () => {
  expect(read({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix it' })).toEqual({ does: 'request', window: at, text: 'Fix it' });
});

test('of a request only what the user said is kept', () => {
  const prompt = '<ide_opened_file>The user opened a.ts</ide_opened_file>\n<system-reminder>\nnotes\n</system-reminder>Fix this:\n<pasted_content id="ab">\nboom\n</pasted_content id="ab">';
  expect(read({ hook_event_name: 'UserPromptSubmit', prompt })).toMatchObject({ text: 'Fix this:\n\nboom' });
});

test('news of a task in the background is no request', () => {
  expect(read({ hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' })).toBeNull();
});

test('a command that worked, with both its outputs', () => {
  expect(read({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'foo | tail' }, tool_response: { stdout: 'a', stderr: 'b', interrupted: false } }))
    .toEqual({ does: 'result', window: at, result: { id: 't1', tool: 'Bash', command: 'foo | tail', output: 'a\nb', failed: false, interrupted: false, file: undefined } });
});

test('one that was stopped', () => {
  expect(read({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { stdout: '', stderr: '', interrupted: true } })).toMatchObject({ result: { interrupted: true } });
  expect(read({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'x' }, error: 'e', is_interrupt: true })).toMatchObject({ result: { interrupted: true } });
});

test('one that failed', () => {
  expect(read({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'x' }, error: 'Exit code 1\nno', is_interrupt: false }))
    .toMatchObject({ does: 'result', result: { id: 't1', command: 'x', output: 'Exit code 1\nno', failed: true } });
});

test('an edit names its file, and nothing of what was written is sent on', () => {
  const e = read({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: '/shop/a.ts', new_string: 'secret plan' }, tool_response: { filePath: '/shop/a.ts', originalFile: 'secret plan' } });
  expect(e).toMatchObject({ result: { file: '/shop/a.ts', output: '', failed: false } });
  expect(JSON.stringify(e)).not.toContain('secret plan');
});

test('a very long output is cut before it is sent', () => {
  const e = read({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'x' }, tool_response: { stdout: `start${'x'.repeat(5_000_000)}end`, stderr: '' } });
  expect(JSON.stringify(e).length).toBeLessThan(300_000);
  expect(JSON.stringify(e)).toMatch(/start.*end/s);
});

test('stopped, failed and closed', () => {
  expect(read({ hook_event_name: 'Interrupt', source: 'user' })).toEqual({ does: 'stopped', window: at });
  expect(read({ hook_event_name: 'StopFailure', error: 'rate_limit' })).toEqual({ does: 'stopped', window: at });
  expect(read({ hook_event_name: 'SessionEnd', reason: 'clear' })).toEqual({ does: 'end', window: at });
});

test('what is unknown or not whole is left alone', () => {
  for (const e of [{ hook_event_name: 'Stop' }, { hook_event_name: 'PostToolUse' }, { hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'UserPromptSubmit', prompt: 'a', session_id: 7 }, {}]) expect(read(e)).toBeNull();
  expect(eventOf('claude-code', null, {})).toBeNull();
  expect(eventOf('claude-code', [], {})).toBeNull();
});

test("what our plugin for opencode says is taken over, and nothing that has no window", () => {
  const window = { session: 'ses_1', client: 'opencode', folder: '/shop' };
  const say = (e: object) => eventOf('opencode', { session: 'ses_1', folder: '/shop', ...e }, {});
  expect(say({ does: 'request', text: 'Fix it' })).toEqual({ does: 'request', window, text: 'Fix it' });
  expect(say({ does: 'result', tool: 'shell', id: 'c1', command: 'x', output: 'Exit code 3', failed: true, denied: false })).toMatchObject({ does: 'result', window, result: { command: 'x', failed: true } });
  expect(say({ does: 'stopped' })).toEqual({ does: 'stopped', window });
  for (const e of [{ does: 'request', text: ' ' }, { does: 'result' }, { does: 'hello' }, { does: 'stopped', session: '' }]) expect(say(e)).toBeNull();
  expect(eventOf('no-such-tool', {}, {})).toBeNull();
});
