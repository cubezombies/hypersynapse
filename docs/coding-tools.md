# One memory for your coding tools

Claude Code, opencode and Grok Build start every session from nothing. With HyperSynapse they share a memory on your computer:
what one of them learned in a project, the others know too.

## Set it up

1. Download the program for your system from the [releases](https://github.com/cubezombies/hypersynapse/releases) and unpack it to a
   folder where it can stay. The tools start it from there. On a Mac, first run `xattr -d com.apple.quarantine <archive>` on the
   download: the program is not signed by a registered developer.
2. In that folder, run one line for each tool you use. In PowerShell:

```powershell
.\hypersynapse-service.exe setup claude-code
.\hypersynapse-service.exe setup opencode
.\hypersynapse-service.exe setup grok
```

It lists what it will change and asks before it does anything. Then open a new window of the tool.

| Tool | What setup adds | State |
|---|---|---|
| Claude Code | A plugin, from a folder beside your memories | Tested with 2.1.357. Needs 2.1.139 or later. Before 2.1.335 it does not notice when you stop a task |
| opencode 2 | One plugin file in `~/.config/opencode/plugins` | Tested with 2.2. opencode 1 does not know this kind of plugin |
| Grok Build | Entries in `~/.cursor/mcp.json` and `~/.cursor/hooks.json`, and a file in `~/.grok/hooks`. What others put there stays | Made from its documentation, not yet tried with the real program |

After you move the program or unpack a new version, run setup again. Windows that are still open go on with the newer version by themselves. `--yes` skips the question, for scripts.

**To take it out again:** the same line with `--remove`. Your memories stay where they are.

## What it does while you work

- **It brings what fits.** With each request you send, the tool's model gets the few memories and lessons that fit, marked as information
  and not as orders. In Grok Build they arrive with the first result of a task, because it takes nothing beside a request.
- **It notices what goes wrong.** When a command fails, HyperSynapse writes down what was tried, what came back, and what worked in the end. A
  search that finds nothing, or a command you refused, is not counted.
- **It keeps to what you allow.** You can leave a project out. Commands that work in its folder or name a path in it are then not
  stored, from other projects either. A path hidden in a variable or a script is not recognised.
- **It keeps projects apart.** The project is the git repository your tool works in, or else its folder. Each has a vault
  file of its own. If you open several windows in one folder above your projects, `remember` and `recall` use that folder's own vault
  as long as the windows work in different projects. A second vault, **Everywhere**, is for what should be known in all of them.
- **It stays out of the way.** A tool waits at most one second for an answer, and up to two more if the memory still has to
  start. Without an answer it goes on without memories.

The model can also use the memory itself:

| Tool | For |
|---|---|
| `recall` | looking something up |
| `remember` | storing a fact, a decision or a lesson. A rule only counts once you approve it |
| `why` | saying where a memory comes from |
| `not_helpful` | having a memory come up less often |
| `open_window` | opening the memory window, when you ask for it |
| `learn` | going over past work, when you ask for it |

### Learning from past work

Type `/hypersynapse:learn` in Claude Code or `/learn` in opencode, or ask Grok Build to learn from past work. The model you are using then
goes through what was recorded, finds the lessons in it, and says which tasks each one is about. That uses your allowance, about one short answer
for each question and at most 40 a day in a project. HyperSynapse never does it on its own.

## The memory window

Ask your tool to open the memory window, or run

```powershell
.\hypersynapse-service.exe window
```

There you see everything that is stored, correct or delete it, approve rules, and see whether a lesson helped. Choose the project at the
top. Under **Settings** you can rename a project or leave it out: then nothing of it is read or stored.

If a task was recorded wrongly, open it. You can change how it ended, and press **Not a slip** beside something that failed on
purpose.

The window needs Edge, Chrome, Brave or Chromium. It is a window of its own, apart from your browsing, and the page in it can reach no network.

## Where it is kept

| System | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\HyperSynapse\coding` |
| macOS | `~/Library/Application Support/HyperSynapse/coding` |
| Linux | `~/.local/share/hypersynapse/coding` |

For another folder, add `--home <folder>` to setup and to `window`. To take your memories along, close your tools and move the folder first.

- Everything stays on your computer. No network port is opened: the programs talk through a named pipe on Windows and a socket file elsewhere, and
  each side has to prove that it knows a secret from this folder.
- What is recognised as a password or key is blanked out of requests, commands and their output before they are stored. When the model wants
  to remember a text with one, it is refused. No list of such patterns is complete.
- The vaults are not encrypted. Anyone who can read your files can read them.
- Each vault has a backup every day and [repairs itself](integration.md#damage-and-repair) if its file is damaged.

## If something does not work

- **No memories arrive.** The first request in a new project has none yet. Ask the tool to use `recall`: it says what is wrong if
  the memory cannot be reached.
- **The window does not open.** Run the `window` line above in a terminal: it says why. If your browser is in an unusual place, set
  `HYPERSYNAPSE_BROWSER` to its program. `HYPERSYNAPSE_BROWSER_FLAGS` adds options for it.
- **Your organisation has switched plugins or hooks off.** Then only the model's own tools are left, or nothing.

## For other tools

Any tool that speaks the Model Context Protocol can use the memory. Give it `hypersynapse-service connect` as a server over
standard input and output, started in the project's folder. It then has the six tools above, but nothing is noticed on its own.
