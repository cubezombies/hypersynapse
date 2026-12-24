import type { Self } from './commands.js';

export const PLUGIN = 'hypersynapse';
/** What the command for learning asks of the model. */
export const LEARN = 'Learn from past work with the hypersynapse memory: call its tool `learn`, answer its question, and go on until it has none left. Do nothing else meanwhile.';

/** The files of a Claude Code plugin, and of the marketplace that offers it, by path. They name this program and this home folder. */
export function claudeCodeFiles(self: Self, home: string): Record<string, string> {
  const run = (...args: string[]) => ({ command: self.command, args: [...self.args, ...args, '--home', home] });
  const hook = (more: object = {}) => ({ type: 'command', ...run('hook', 'claude-code'), ...more });
  /** Claude Code does not wait for these. */
  const aside = [{ hooks: [hook({ async: true, timeout: 30 })] }];
  const files = {
    '.claude-plugin/marketplace.json': {
      name: PLUGIN, owner: { name: 'HyperSynapse' }, description: 'The memory your coding tools share, on this computer.',
      plugins: [{ name: PLUGIN, source: `./${PLUGIN}`, description: 'Brings fitting memories and lessons to each request.' }]
    },
    [`${PLUGIN}/.claude-plugin/plugin.json`]: {
      name: PLUGIN, version: self.version, description: 'One memory for all your coding tools. It brings what fits to each request and learns from what went wrong.',
      license: 'Apache-2.0', repository: 'https://github.com/cubezombies/hypersynapse'
    },
    [`${PLUGIN}/.mcp.json`]: { mcpServers: { memory: run('connect') } },
    [`${PLUGIN}/hooks/hooks.json`]: {
      hooks: {
        UserPromptSubmit: [{ hooks: [hook({ timeout: 10 })] }],
        PostToolUse: [{ matcher: 'Bash|PowerShell|Edit|Write|NotebookEdit', ...aside[0] }],
        PostToolUseFailure: aside,
        Interrupt: [{ hooks: [hook({ timeout: 10 })] }],
        StopFailure: aside,
        SessionEnd: [{ hooks: [hook()] }]
      }
    }
  };
  return {
    ...Object.fromEntries(Object.entries(files).map(([path, content]) => [path, `${JSON.stringify(content, null, 2)}\n`])),
    [`${PLUGIN}/commands/learn.md`]: `---\ndescription: Learn from past work in this project. Uses your allowance, about one short answer per question.\n---\n\n${LEARN}\n`
  };
}
