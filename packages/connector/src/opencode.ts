import { LEARN } from './claudeCode.js';
import type { Self } from './commands.js';

/**
 * The plugin for opencode 2, one file for its folder of plugins. It imports nothing but Node's own modules: a file there cannot.
 * It says what happens to this program, one process each, and puts the memories next to the request they belong to.
 */
export function opencodePlugin(self: Self, home: string): string {
  const run = (...args: string[]) => JSON.stringify([self.command, ...self.args, ...args, '--home', home]);
  return `// HyperSynapse for opencode 2. Written by its setup; changes are lost at the next one.
import { spawn } from "node:child_process";

const HOOK = ${run('hook', 'opencode')};
const MEMORY = ${run('connect')};
const LONGEST_WAIT = 4000;
const KEPT = 500;

/** Whatever goes wrong, opencode goes on without memories. */
const tell = (event) => new Promise((done) => {
  try {
    const child = spawn(HOOK[0], HOOK.slice(1), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const late = setTimeout(() => { done(""); child.kill(); }, LONGEST_WAIT);
    let answer = "";
    child.stdout.setEncoding("utf8").on("data", (part) => { answer += part; });
    child.on("error", () => { clearTimeout(late); done(""); });
    child.on("close", () => { clearTimeout(late); done(answer); });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(event));
  } catch { done(""); }
});

const cut = (text) => text.length <= 120000 ? text : text.slice(0, 100000) + "\\n…\\n" + text.slice(-20000);
const textOf = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((c) => c?.type === "text" ? c.text : "").join("\\n") : "";

export default {
  id: "hypersynapse",
  async setup(ctx) {
    const folder = ctx.location.directory;
    /** What was found for a request, by its message, so that the conversation before it stays the same for the model. */
    const found = new Map();
    const parents = new Map();
    /** The user's session: a helper's session belongs to the one that sent it. */
    const top = async (id) => {
      for (let up = 0; up < 10; up += 1) {
        if (!parents.has(id)) parents.set(id, (await ctx.session.get({ sessionID: id }).catch(() => undefined))?.parentID);
        const parent = parents.get(id);
        if (!parent) break;
        id = parent;
      }
      return id;
    };
    const say = async (does, session, more) => tell({ does, session: await top(session), folder, ...more });

    await ctx.mcp.transform((servers) => {
      servers.set("hypersynapse", { type: "local", command: MEMORY, cwd: folder });
    });

    await ctx.command.transform((commands) => {
      commands.add({
        name: "learn", description: "Learn from past work in this project, with the model of this session",
        execute: async ({ sessionID }) => { await ctx.session.prompt({ sessionID, text: ${JSON.stringify(LEARN)} }); }
      });
    });

    await ctx.session.hook("prompt", async (event) => {
      if (await top(event.sessionID) !== event.sessionID || !event.prompt.text.trim()) return;
      const memories = await say("request", event.sessionID, { text: cut(event.prompt.text) });
      if (!memories) return;
      found.set(event.messageID, memories);
      if (found.size > KEPT) found.delete(found.keys().next().value);
    });

    await ctx.session.hook("context", (event) => {
      event.messages.forEach((message, i) => {
        const memories = message.role === "user" && found.get(message.id);
        if (!memories) return;
        const content = [...message.content, { type: "text", text: memories }];
        event.messages[i] = Object.assign(Object.create(Object.getPrototypeOf(message)), message, { content });
      });
    });

    await ctx.tool.hook("execute.after", (event) => {
      const input = event.input ?? {};
      const command = typeof input.command === "string" ? cut(input.command) : undefined;
      const failed = event.status === "error" || (command !== undefined && Number(event.result?.metadata?.exit ?? 0) !== 0);
      const output = event.status === "error" ? String(event.error?.message ?? event.error) : command === undefined ? "" : textOf(event.result?.content);
      const exit = event.result?.metadata?.exit;
      // Not waited for: the model goes on meanwhile.
      void say("result", event.sessionID, {
        id: event.id, tool: event.tool, command, failed, denied: event.status === "error" && /rejected permission|specified a rule|user dismissed/.test(output), file: input.filePath ?? input.path, cwd: input.workdir,
        output: cut(failed && exit !== undefined ? "Exit code " + exit + "\\n" + output : output)
      });
    });

    let over = false;
    void (async () => {
      const events = ctx.event.subscribe({ types: ["session.execution.interrupted", "session.execution.failed"] });
      for await (const event of events) {
        if (over) break;
        if (event.data.reason === undefined || event.data.reason === "user") void say("stopped", event.data.sessionID);
      }
    })().catch(() => {});
    return () => { over = true; };
  }
};
`;
}
