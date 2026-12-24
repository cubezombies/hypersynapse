import type { HubClient } from './hubClient.js';
import type { At, ToolResult } from './tasks.js';

/** What a coding tool says has happened, in the hub's words. */
export type Event =
  | { does: 'request'; window: At; text: string; later?: boolean }
  | { does: 'result'; window: At; result: ToolResult }
  | { does: 'stopped' | 'end'; window: At };
type Env = Record<string, string | undefined>;
type Fields = Record<string, any>;

const LONGEST = 120_000;
/** The whole beginning matters more than the end: a slip at its start still names what was tried. */
const short = (text: string) => (text.length <= LONGEST ? text : `${text.slice(0, LONGEST - 20_000)}\n…\n${text.slice(-20_000)}`);
const text = (x: unknown) => (typeof x === 'string' ? x : '');
const fields = (x: unknown): Fields => (typeof x === 'object' && x !== null && !Array.isArray(x) ? x : {});

/** A prompt without what the tool itself put around the user's words. */
const saidByUser = (prompt: string) => prompt
  .replace(/<(system-reminder|ide_\w+)\b[^>]*>[\s\S]*?<\/\1>/g, '')
  .replace(/^<\/?pasted_content\b[^>]*>$/gm, '')
  .trim();

/** Claude Code's hook input. */
function claudeCode(e: Fields, env: Env): Event | null {
  // Grok Build runs Claude Code's hooks, too, and has its own.
  if (env.GROK_HOOK_EVENT || e.cursor_version) return null;
  const folder = env.CLAUDE_PROJECT_DIR || text(e.cwd);
  if (!text(e.session_id) || !folder) return null;
  const window: At = { session: e.session_id, client: 'claude-code', folder };
  switch (e.hook_event_name) {
    case 'UserPromptSubmit': {
      const said = saidByUser(text(e.prompt));
      // The end of a task in the background arrives like a request, but nobody asked for something new.
      return said && !said.startsWith('<task-notification') ? { does: 'request', window, text: short(said) } : null;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      if (!text(e.tool_name)) return null;
      const [input, response, failed] = [fields(e.tool_input), fields(e.tool_response), e.hook_event_name === 'PostToolUseFailure'];
      const command = typeof input.command === 'string' ? input.command : undefined;
      // What a tool read or wrote is not needed, so it is not sent on.
      const output = failed ? text(e.error) : command === undefined ? '' : [response.stdout, response.stderr].map(text).filter(Boolean).join('\n');
      return {
        does: 'result', window,
        result: {
          id: text(e.tool_use_id) || undefined, tool: e.tool_name, command: command && short(command), output: short(output), failed,
          interrupted: response.interrupted === true || e.is_interrupt === true, file: text(input.file_path) || text(input.notebook_path) || text(input.path) || undefined, cwd: text(e.cwd) || undefined
        }
      };
    }
    case 'Interrupt':
    case 'StopFailure':
      return { does: 'stopped', window };
    case 'SessionEnd':
      return { does: 'end', window };
    default:
      return null;
  }
}

/** What our own plugin for opencode says, already in the hub's words. */
function opencode(e: Fields): Event | null {
  if (!text(e.session) || !text(e.folder)) return null;
  const window: At = { session: e.session, client: 'opencode', folder: e.folder };
  switch (e.does) {
    case 'request': return text(e.text).trim() ? { does: 'request', window, text: short(e.text) } : null;
    case 'result': return text(e.tool) ? {
      does: 'result', window,
      result: { id: text(e.id) || undefined, tool: e.tool, command: typeof e.command === 'string' ? short(e.command) : undefined, output: short(text(e.output)), failed: e.failed === true, denied: e.denied === true, file: text(e.file) || undefined, cwd: text(e.cwd) || undefined }
    } : null;
    case 'stopped': return { does: 'stopped', window };
    default: return null;
  }
}

/** `/f:/shop`, as an editor writes it, as the system does. */
const asPath = (x: unknown) => text(x).replace(/^\/(?=[a-z]:)/i, '');
const parsed = (x: unknown): Fields => { try { return fields(typeof x === 'string' ? JSON.parse(x) : x); } catch { return {}; } };

/** Grok Build's desktop app. */
function grok(e: Fields, env: Env): Event | null {
  // The terminal reads the desktop app's hooks, too, and has its own.
  if (env.GROK_HOOK_EVENT) return null;
  const [session, folder] = [text(e.conversation_id) || text(e.session_id), env.CURSOR_PROJECT_DIR || asPath(e.workspace_roots?.[0]) || text(e.cwd)];
  if (!session || !folder) return null;
  const window: At = { session, client: 'grok-build', folder };
  const [input, name] = [parsed(e.tool_input), text(e.tool_name)];
  const about = { id: text(e.tool_use_id) || undefined, tool: name, command: typeof input.command === 'string' ? short(input.command) : undefined, file: asPath(input.file_path ?? input.path) || undefined, cwd: asPath(input.working_directory) || asPath(e.cwd) || undefined };
  switch (e.hook_event_name) {
    // It takes no context with a request, only with a result.
    case 'beforeSubmitPrompt': return saidByUser(text(e.prompt)) ? { does: 'request', window, text: short(saidByUser(e.prompt)), later: true } : null;
    case 'postToolUse': {
      if (!name) return null;
      const out = parsed(e.tool_output);
      const exit = Number(out.exitCode ?? out.exit_code ?? 0);
      const said = [out.stdout, out.stderr, out.output].map(text).filter(Boolean).join('\n');
      return { does: 'result', window, result: { ...about, failed: about.command !== undefined && exit !== 0, output: about.command === undefined ? '' : short(exit ? `Exit code ${exit}\n${said}` : said) } };
    }
    case 'postToolUseFailure':
      return name ? { does: 'result', window, result: { ...about, failed: true, output: short(text(e.error_message)), interrupted: e.is_interrupt === true, denied: e.failure_type === 'permission_denied' } } : null;
    case 'stop': return e.status === 'aborted' || e.status === 'error' ? { does: 'stopped', window } : null;
    case 'sessionEnd': return { does: 'end', window };
    default: return null;
  }
}

/** Grok Build's terminal. Which fields hold the prompt and a result is not documented, so the likely names are tried. */
function grokTerminal(e: Fields, env: Env): Event | null {
  const first = (...names: string[]) => names.map((n) => e[n]).find((x) => x !== undefined && x !== null);
  const [session, folder] = [text(first('sessionId', 'session_id')) || env.GROK_SESSION_ID, text(first('workspaceRoot', 'cwd')) || env.GROK_WORKSPACE_ROOT];
  if (!session || !folder) return null;
  const window: At = { session, client: 'grok-build', folder };
  const event = text(first('hookEventName', 'hook_event_name')) || env.GROK_HOOK_EVENT;
  switch (event) {
    case 'UserPromptSubmit': {
      const said = saidByUser(text(first('prompt', 'userPrompt', 'user_prompt')));
      return said ? { does: 'request', window, text: short(said) } : null;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      const [name, input] = [text(first('toolName', 'tool_name')), parsed(first('toolInput', 'tool_input'))];
      if (!name) return null;
      const command = typeof input.command === 'string' ? input.command : undefined;
      const raw = first('error', 'errorMessage', 'error_message', 'toolOutput', 'tool_output', 'toolResult', 'tool_result', 'toolResponse', 'tool_response');
      const out = parsed(raw);
      const exit = Number(out.exitCode ?? out.exit_code ?? 0);
      const failed = event === 'PostToolUseFailure' || (command !== undefined && exit !== 0);
      const said = [out.stdout, out.stderr, out.output].map(text).filter(Boolean).join('\n') || text(raw);
      return {
        does: 'result', window,
        result: {
          id: text(first('toolUseId', 'tool_use_id', 'toolCallId')) || undefined, tool: name, command: command && short(command), failed,
          output: failed || command !== undefined ? short(exit ? `Exit code ${exit}\n${said}` : said) : '', interrupted: first('isInterrupt', 'is_interrupt') === true, file: text(input.file_path ?? input.path) || undefined, cwd: text(e.cwd) || undefined
        }
      };
    }
    case 'StopFailure': return { does: 'stopped', window };
    case 'SessionEnd': return { does: 'end', window };
    default: return null;
  }
}

interface Tool {
  read(e: Fields, env: Env): Event | null;
  /** What the tool wants to be told, given what was found. */
  answer(does: Event['does'], memories: string): string;
}
const TOOLS: Record<string, Tool> = {
  'claude-code': { read: claudeCode, answer: (_, m) => m && JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: m } }) },
  opencode: { read: opencode, answer: (_, m) => m },
  grok: { read: grok, answer: (does, m) => JSON.stringify(does === 'request' ? { continue: true } : m ? { additional_context: m } : {}) },
  // It ignores what a hook prints: the model asks for memories itself.
  'grok-terminal': { read: grokTerminal, answer: () => '' }
};

/** Null for what does not matter here, or cannot be read. */
export const eventOf = (tool: string, input: unknown, env: Env): Event | null => (Object.hasOwn(TOOLS, tool) ? TOOLS[tool].read(fields(input), env) : null);

/** Passes the event on. The answer is what the tool should print. */
export async function tell(hub: HubClient, tool: string, event: Event): Promise<string> {
  const found = async (): Promise<string> => {
    switch (event.does) {
      case 'request': return (await hub.task.request({ ...event.window, text: event.text, later: event.later })).text;
      case 'result': return (await hub.task.result({ ...event.window, ...event.result })).text;
      case 'stopped': await hub.task.stopped(event.window); return '';
      case 'end': await hub.task.end(event.window); return '';
    }
  };
  return TOOLS[tool].answer(event.does, await found());
}
