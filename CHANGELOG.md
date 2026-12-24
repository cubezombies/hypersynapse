# Changelog

HyperSynapse follows [semantic versioning](https://semver.org). Before 1.0 a minor version may change the API. Vaults made by
any version since 0.1.0 open in every later one.

## 0.11.0 (2026-12-24)

- One memory for your coding tools. `hypersynapse-service setup claude-code`, `opencode` or `grok` connects a tool. Fitting
  memories then come with each request, and what goes wrong on the way is noticed without the model having to say it.
  [The guide](docs/coding-tools.md) has the details.
- The memory window opens from the program itself, in an installed Edge, Chrome, Brave or Chromium: `hypersynapse-service window`.
- Tasks take `slips`, the number of things that went wrong on the way. It is stored and shown; the lessons' counts do not use it yet.
- The user can correct how a task was recorded: `userApi.correctExperience`, and in the vault window.
- A host with several vaults can let the user switch between them in one window (`window.vaultHost`).
- More kinds of keys are recognised and not stored: GitLab, Stripe, npm, Hugging Face, Docker, temporary AWS keys and JWTs.
- Programs for Linux x64 and for Macs with an Apple chip.
- Protocol 1.8.0. The vault format is still 6.

## 0.10.0 (2026-12-23)

This release also brings everything listed under 0.9.0, which was not released on its own: above all, a damaged vault now
repairs itself.

- Whether a lesson helps. Each lesson shows how often its kind of task ran into trouble before it and since, and the new
  Learning view shows it for all of them. The app's own model says which tasks a lesson is about, without being told how they
  ended. A lesson that doesn't seem to help loses its place in the prompt. [The guide](docs/integration.md#does-a-lesson-help)
  says what the counts mean and what they don't. New settings: `proof.enabled` and `proof.perDay`.
- "Why did you say that?" Each recall returns a `recallId`. Open the vault window with it, and the window shows the memories
  that answer was given and how each was found. [The guide](docs/integration.md#why-did-you-say-that) has the details. No
  question and no answer is stored, and the user sets how long the records are kept.
- "This is wrong." The user can correct or archive a memory, and everything that was learned from it is held back until they
  have looked at it.
- Experiences take `recallIds`, so that the vault knows which lessons a task was given.
- Fixed: after a crash, a vault could refuse to open as "open in another process" when the service got the same process
  number as before. In a container that could happen after every crash.
- `scripts/judge-trial.mjs` measures how well a model matches tasks to lessons.
- Exports take along which tasks belong to a lesson, what the user decided about them, and what was called wrong.
- Vault format 6. A vault opened by this version opens read-only in 0.8.0. A copy from before the change is kept beside it.
- Protocol 1.7.0.

## 0.9.0 (not released on its own, part of 0.10.0)

- A damaged vault repairs itself. The service notices damage when the vault opens, when a call meets it, and in a full check once
  a day. It builds a new vault from what can still be read and from the newest good backup, and keeps the damaged file. The
  user sees what was kept and what was lost in Catch up. [The guide](docs/integration.md#damage-and-repair) has the details.
- `userApi.healthStatus`, `checkHealth` and `dismissRepair`, and `onRepair` (`on_repair` in Python).
- Each new backup is checked, and the list of backups says so.
- [A torture test](docs/stability.md) and its results.
- An app that was killed in the instant it opened a vault no longer finds the vault "open in another process" for the next five
  seconds.
- Vault format 5. A vault opened by this version opens read-only in 0.8.0. A copy from before the change is kept beside it.
- Protocol 1.6.0.

## 0.8.0 (2026-12-22)

- The project is now called HyperSynapse. It was Engram until 0.7.0. The names an app uses changed with it: the program is
  `hypersynapse-service` with `hypersynapse-sqlite.node` beside it, and the TypeScript client is `@hypersynapse/client`.
  Vaults, backups and keys are untouched, and exports made by earlier versions still import.
- On Linux and macOS, an encrypted vault cut down to a few bytes is reported as damaged. Before, a new vault was started over
  it.
- A Python client, `hypersynapse-client`, with the same behaviour as the TypeScript one, `AsyncVault` for asyncio, and a sample
  app.
- An example of the vault window in a Tauri app, and guide sections on Tauri and on several vaults in one app.
- Release files with checksums: the service with the vault window, and a package for each client.
- Third-party notices.
- `reflection.stop()` called twice now waits both times.

## 0.7.0 (2026-12-22)

- Reflection: while the user is away, the app's own model goes over the vault and looks for lessons, duplicates and
  contradictions. It is limited per day, stops when the user is back, and every result can be undone in Catch up.
- Prompt text for a memory of nothing but line breaks no longer takes seconds.
- Released under the Apache License 2.0.
- Protocol 1.5.0.

## 0.6.0 (2026-12-22)

- The vault window opens on the brain, where every memory is a dot, with a Catch up panel beside it.
- Protocol 1.4.0.

## 0.5.1 (2026-12-22)

- The graph view works in a real browser again.

## 0.5.0 (2026-12-22)

- Encrypted vaults: an optional key for the vault, its write log and its backups, and `encryptVault` for existing ones.
- The service now needs `hypersynapse-sqlite.node` beside it.

## 0.4.0 (2026-12-22)

- Learning memory: experiences, lessons that earn their place in the prompt, and memories that bring each other back.

## 0.3.0 (2026-12-22)

- Settings, archiving of unused memories, optional deletion, daily backups with restore, and consolidation.

## 0.2.0 (2026-12-22)

- Fixes from an independent review of what a model may do, the protection of rules, and very large requests.

## 0.1.0 (2026-12-11)

- The first version: the service, the TypeScript client and the vault window.
