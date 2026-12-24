import type { HubClient } from './hubClient.js';
import type { At, ToolResult } from './tasks.js';

/** What a coding tool says has happened, in the hub's words. */
export type Event =
  | { does: 'request'; window: At; text: string }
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
          interrupted: response.interrupted === true || e.is_interrupt === true, file: text(input.file_path) || text(input.notebook_path) || undefined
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
      result: { id: text(e.id) || undefined, tool: e.tool, command: typeof e.command === 'string' ? short(e.command) : undefined, output: short(text(e.output)), failed: e.failed === true, denied: e.denied === true, file: text(e.file) || undefined }
    } : null;
    case 'stopped': return { does: 'stopped', window };
    default: return null;
  }
}

const TOOLS: Record<string, (e: Fields, env: Env) => Event | null> = { 'claude-code': claudeCode, opencode };

/** Null for what does not matter here, or cannot be read. */
export const eventOf = (tool: string, input: unknown, env: Env): Event | null => (Object.hasOwn(TOOLS, tool) ? TOOLS[tool](fields(input), env) : null);

/** Passes the event on. The answer is what the tool should print: memories for a request, nothing otherwise. */
export async function tell(hub: HubClient, event: Event): Promise<string> {
  switch (event.does) {
    case 'request': {
      const found = await hub.task.request({ ...event.window, text: event.text });
      if (event.window.client === 'opencode' || !found.text) return found.text;
      return JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: found.text } });
    }
    case 'result': await hub.task.result({ ...event.window, ...event.result }); return '';
    case 'stopped': await hub.task.stopped(event.window); return '';
    case 'end': await hub.task.end(event.window); return '';
  }
}
