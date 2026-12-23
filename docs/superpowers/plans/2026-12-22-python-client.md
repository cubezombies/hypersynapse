# Python Client and Sample App (3b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Python app can use HyperSynapse with the same behaviour, guarantees and prompt text as a TypeScript app, shown by a small sample app that runs as a test.

**Architecture:** `packages/client-py` is a plain standard-library package that starts and supervises the service and speaks its line protocol from threads. `AsyncVault` wraps the same code in a small thread pool. Two JSON files in `packages/protocol/fixtures` describe the prompt text and the method names; both clients are tested against them, so neither can drift.

**Tech Stack:** Python ≥ 3.10 (standard library only, `unittest`), the existing TypeScript workspaces and vitest.

**Spec:** docs/superpowers/specs/2026-12-22-any-app-design.md (§5.3, §5.6, §6). Hosting the window and several vaults per app are plan 3c.

## Global Constraints

- Location `packages/client-py`, import name `hypersynapse_client`, Python 3.10 or later, **no dependencies**, tests included.
- Protocol stays 1.3.0, vault format 3. The service does not change.
- The model side is always stored as untrusted and offers no user method.
- Same behaviour as the TypeScript client: `hello`, host defaults after every start, 30 s request timeout, at most 3 restarts in 60 s with a delay of 250 ms × attempt, 2 s for a clean shutdown before a kill, no console window on Windows, no service left running if the app dies.
- `format_for_prompt` returns exactly the text `formatForPrompt` returns.
- The key never appears in arguments, environment variables, logs, errors, `repr` or files.
- Parameters and results keep the protocol's names (`tokenBudget`, `memoryIds`); only method names are snake_case.
- Commits end with the session's attribution line. No push or merge without the owner's word.

## Language differences (measured 2026-12-22, Python 3.14 against Node 26)

| | JavaScript | Python | What to do |
|---|---|---|---|
| `\s` | includes U+FEFF; not U+001C–001F, U+0085 | includes U+001C–001F, U+0085; not U+FEFF | spell the JavaScript set out |
| `^` with the multiline flag | after `\n`, `\r`, U+2028, U+2029 | after `\n` only | `(?<![^\n\r\u2028\u2029])` |
| Unpaired surrogates in JSON | written as `\udXXX` | cannot be encoded as UTF-8 | fall back to `ensure_ascii=True` |
| NaN in JSON | `null` | `NaN`, which is not JSON | `allow_nan=False`, reported as `INVALID_PARAMS` |
| `from` as a keyword argument | fine | syntax error | methods also take one dict |

## Review Focus

1. Many threads call at once, and the service crashes meanwhile: every call gets its own answer or an error, none hangs (Task 3).
2. The app is killed, or exits without `close()`: the service ends and the vault opens again (Task 3).
3. The app's `on_log` raises, or itself calls the vault: the client keeps working and does not deadlock (Task 3).
4. An `asyncio` call is cancelled or times out: the vault stays usable, and the event loop is never blocked by a restart (Task 4).
5. Memory text with unusual line breaks or invisible characters tries to open a prompt section: same escaped text as in TypeScript (Task 1 and 2).

---

### Task 1: One shared description for both clients

**Files:**
- Create: `packages/protocol/fixtures/prompt-cases.json`, `packages/protocol/fixtures/client-api.json`, `packages/client-ts/test/shared.test.ts`
- Modify: `packages/protocol/scripts/emit-schema.ts`

**Interfaces:**
- Produces:
  - `prompt-cases.json`: `Array<{ name: string; recall: RecallResult; expected: string }>`.
  - `client-api.json`: `{ "model": Record<camelCaseName, protocolMethod>, "user": {…}, "notOffered": string[] }`. `notOffered` is `["shutdown", "settings.defaults"]`: the client itself sends those.
  - `protocol.json` gains `"limits"`: the `LIMITS` object.

- [ ] **Step 1: Write the failing tests** in `shared.test.ts`:
  - `the prompt text matches the shared examples`: `expect(formatForPrompt(c.recall)).toBe(c.expected)` for every case, and at least 40 cases.
  - `both APIs offer exactly the shared methods`: with a service (the `SERVICE` constant of `client.test.ts`), `Object.keys(modelApi).sort()` equals the keys of `model`; `Object.keys(userApi).sort()` equals the keys of `user` plus `call`.
  - `every protocol method is offered by a client or listed as not offered`: the values of `model` and `user` plus `notOffered` equal `METHOD_NAMES` as a set; every value of `model` has scope `model`.
- [ ] **Step 2:** Run `npx vitest run packages/client-ts/test/shared.test.ts` → FAIL (files missing).
- [ ] **Step 3: Write the files.** `client-api.json` by hand from `apis.ts`. The prompt cases must cover: nothing at all; each section alone; all sections together in order; an untrusted rule; `lessons` absent; attributes holding `& " < >`; `<memory`, `</MEMORY`, `<Memory ` in title and body; `# heading` at the start, after spaces and after blank lines; **and one case for each of U+0009–000D, U+001C–001F, U+0085, U+00A0, U+180E, U+2028, U+2029, U+FEFF placed before `#`, in a rule, a lesson and a reference memory**; text in Swedish, Japanese and emoji; an unpaired surrogate. Write `expected` with a one-off script that calls `formatForPrompt`, then read the results once by eye: no line of memory text outside `<memory>` may start a section. Do not commit the script.
- [ ] **Step 4:** Run → PASS. `npm run schema`, typecheck → clean. Commit `test: one shared description of the client API and prompt text`.

---

### Task 2: The Python package and the prompt text

**Files:**
- Create in `packages/client-py`: `pyproject.toml`, `README.md`, `hypersynapse_client/__init__.py`, `hypersynapse_client/py.typed`, `hypersynapse_client/errors.py`, `hypersynapse_client/prompt.py`, `tests/__init__.py`, `tests/helpers.py`, `tests/test_prompt.py`, `tests/test_protocol.py`
- Modify: `package.json` (script `"test:py": "python -m unittest discover -s packages/client-py -t packages/client-py"`), `.gitignore` (`__pycache__/`, `*.egg-info/`)

**Interfaces:**
- Produces:
  - `class VaultError(Exception)`: `VaultError(code: int, message: str, data: Any = None)` with those three attributes; `str(e) == message`.
  - `ERROR_CODES: Mapping[str, int]`, `PROTOCOL_VERSION: str`, `LINE_MAX_BYTES: int`, `__version__: str`.
  - `format_for_prompt(recall: Mapping[str, Any]) -> str`.
  - `tests/helpers.py`: `ROOT: Path`, `SERVICE: dict` (`command` = `node`, `args` = `["--import", "tsx", ".../service/src/main.ts"]`, run with `cwd` at `ROOT` by the tests), `fresh_dir(name: str) -> Path` under the repository's `tmp/`.

- [ ] **Step 1: Write failing tests:**
  - `test_shared_examples`: every case in `prompt-cases.json` gives `expected`, each in its own `subTest(name)`.
  - `test_constants_match_the_protocol`: `ERROR_CODES`, `PROTOCOL_VERSION` and `LINE_MAX_BYTES` equal `errors`, `protocolVersion` and `limits.lineMaxBytes` in `protocol.json`; `__version__` equals the root `package.json` version, also in `pyproject.toml`.
  - `test_no_dependencies`: `pyproject.toml` has `dependencies = []`, and every import in `hypersynapse_client/*.py` (found with `ast`) is relative or in `sys.stdlib_module_names`.
- [ ] **Step 2:** Run `npm run test:py` → FAIL.
- [ ] **Step 3: Implement.** `pyproject.toml`: setuptools backend, name `hypersynapse-client`, `requires-python = ">=3.10"`, no licence field yet (project 4 decides it). In `prompt.py` use only these patterns, never `\s` or `re.M`:

```python
_WS = "\t\n\x0b\x0c\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"   # JavaScript's \s
_HEADING = re.compile(rf"(?<![^\n\r\u2028\u2029])([{_WS}]*)#")
_SPACES = re.compile(rf"[{_WS}\x85]+")
_MEMORY = re.compile(r"<(/?memory)", re.IGNORECASE)
```
- [ ] **Step 4:** Run → PASS. Commit `feat(client-py): package, errors and prompt text`.

---

### Task 3: Starting and supervising the service from Python

**Files:**
- Create: `hypersynapse_client/process.py`, `tests/test_process.py`

**Interfaces:**
- Consumes: Task 2; `packages/client-ts/test/fixtures/fake-service.mjs` (already language-neutral).
- Produces:

```python
class VaultProcess:
    def __init__(self, *, command: str | os.PathLike, args: Sequence[str] = (), vault_path: str | os.PathLike,
                 app_id: str, key: bytes | bytearray | memoryview | str | None = None, request_timeout: float = 30.0,
                 max_restarts: int = 3, on_log: Callable[[str], None] | None = None,
                 defaults: Mapping[str, Any] | None = None, cwd: str | os.PathLike | None = None) -> None: ...
    info: dict[str, Any]
    def start(self) -> None: ...
    def pid(self) -> int | None: ...
    def call(self, method: str, params: Mapping[str, Any] | None = None) -> Any: ...
    def close(self) -> None: ...
def key_hex(key) -> str | None      # 32 bytes or 64 hex characters, else VaultError INVALID_PARAMS without the key
```

- [ ] **Step 1: Write failing tests** (fake service unless marked *real*):
  - `test_calls_and_errors` *real*: `hello` info has `appId`; a missing memory raises `VaultError` 1003; a second process on the same vault raises 1004.
  - `test_threads_get_their_own_answers` *real*: 16 threads × 25 `memory.write` then `memory.get`, each gets its own title back.
  - `test_a_crash_under_load_hangs_nobody` *real*: 8 threads calling in a loop while the service is killed once; every call returns or raises `VaultError` within 10 s, and afterwards a call succeeds with a new `pid()`.
  - `test_restart_waits_for_the_next_start`: runs `ok, crash, ok`; after `boom`, `ping` returns `{"run": 2}`.
  - `test_gives_up_after_too_many`: `max_restarts=2`; after the third crash a call fails in under 0.2 s with `data["reason"] == "service down"`.
  - `test_silent_service_is_killed`: `request_timeout=0.3`; `start` raises with reason `timeout`, and the process is gone within 3 s.
  - `test_large_and_unsendable_requests`: over `LINE_MAX_BYTES` → 1008 and nothing sent; NaN and a `set()` → `INVALID_PARAMS`; an unpaired surrogate is sent and answered.
  - `test_defaults_return_after_a_restart` *real*: `recall.limit` 7 as a default, still 7 after a kill.
  - `test_log_callback_may_fail_or_call_back` *real*: `on_log` raises on each line, and another one calls `recall`; no deadlock, calls still work.
  - `test_key` *real*: a keyed vault opens, reopens after a kill, and refuses no key (1011) and a wrong key (1012). The key is in none of: the process's command line, collected logs, `repr` and `vars` of every public object, error text. Wrong sizes raise before anything starts.
  - `test_old_service_with_a_key_is_refused`: a fake that answers `hello` without `encrypted` → message contains `cannot encrypt`.
  - `test_no_service_survives_the_app` *real*: a child Python opens a vault and is killed; in a second run it returns from `main` without `close()`. Both times the service's pid is gone within 5 s and the vault opens again.
  - `test_close`: twice is fine; afterwards calls fail with reason `closed`; a waiting call is released; a service that ignores `shutdown` is killed after 2 s.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3: Implement** with this shape, which the interface does not settle:
  - One `threading.Condition` guards state (`starting`, `ready`, `restarting`, `down`, `closed`), the current child and the pending map; a separate lock guards writing to stdin. Never hold the condition while writing, reading, sleeping or calling `on_log`.
  - Per child: one daemon thread reads stdout, one reads stderr. Both put log lines on a queue; one more daemon thread per `VaultProcess` empties it and is the only one that calls `on_log`, swallowing its exceptions. A callback can therefore call the vault without blocking the readers.
  - A pending call is registered before its line is written, waits on its own event with the timeout, and removes itself on timeout.
  - When stdout ends: wait for the exit, fail the pending calls with `service exited`, and if the child was the current one and ready, that thread runs the restart loop: drop restarts older than 60 s, stop at `max_restarts` (`down`), else sleep 0.25 × attempt (woken by `close`), start again, and loop on failure.
  - A call made while restarting waits on the condition, at most `request_timeout`.
  - `subprocess.Popen` with three pipes, bytes, `creationflags=CREATE_NO_WINDOW` on Windows. Split lines on `b"\n"` only.
- [ ] **Step 4:** Run the file five times → PASS each time. Commit `feat(client-py): start and supervise the service`.

---

### Task 4: The Python API, encryption and asyncio

**Files:**
- Create: `hypersynapse_client/vault.py`, `hypersynapse_client/encrypt.py`, `hypersynapse_client/aio.py`, `tests/test_vault.py`, `tests/test_aio.py`
- Modify: `hypersynapse_client/__init__.py`

**Interfaces:**
- Produces:

```python
def create_vault(**options) -> Vault                 # VaultProcess options, spelled out in the signature
class Vault:   model_api; user_api; info; pid(); close(); __enter__/__exit__
class AsyncVault:                                    # same members; every method and close() is awaitable
    @classmethod
    async def open(cls, **options) -> AsyncVault     # also: async with
def encrypt_vault(*, command, args=(), vault_path, app_id, key, remove_plain_backups=False, on_log=None, cwd=None) -> dict
```
  Every API method is `method(params: Mapping | None = None, /, **fields)`; fields are added to params. Results are the protocol's dicts, unchanged.

- [ ] **Step 1: Write failing tests:**
  - `test_methods_match_the_shared_list`: for both APIs and both vault classes, the public names equal the keys of `client-api.json` in snake_case (`user_api` also has `call`), and each calls the method the file names.
  - `test_model_writes_are_always_untrusted`: `model_api.write(kind="rule", …, origin="user", trust="trusted")`, and the same through a dict, are stored `origin: model`, `trust: untrusted`, `status: proposed`; `record_experience` likewise.
  - `test_model_api_offers_nothing_else`: `hasattr` is false for every user-only name and `call`; setting or deleting an attribute raises `AttributeError`; public names from `dir()` equal the list.
  - `test_user_defaults`: `user_api.write` stores `user`/`trusted`, and an explicit `trust="untrusted"` is kept.
  - `test_learning_loop`: the TypeScript test of that name, translated, including the `## Lessons learned` text.
  - `test_encrypt_vault`: a plain vault with a backup; the result lists it; the vault then opens only with the key; an open vault raises 1004; a service that dies without an answer raises a message matching `may already be encrypted.*keep the key`.
  - `test_aio`: 50 calls with `asyncio.gather`; a call cancelled by `wait_for` leaves the vault usable; while the service restarts, a 10 ms ticker on the loop never pauses over 200 ms; `async with` closes the service.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3: Implement.** The method names live in one table in `vault.py`; both classes are built from it. API objects have `__slots__` and refuse assignment. `AsyncVault` runs the blocking client in its own `ThreadPoolExecutor(max_workers=8)`, never the loop's default pool, and shuts it down in `close`. State in the `model_api` docstring what the split does and does not do: a model's tool calls cannot reach a user method by name; Python code running in the app's process can always inspect its way there.
- [ ] **Step 4:** Run → PASS. Commit `feat(client-py): vault API, encryption and asyncio`.

---

### Task 5: Sample app, guide and final check

**Files:**
- Create: `examples/python-notes/notes.py`, `examples/python-notes/README.md`, `packages/client-py/tests/test_example.py`
- Modify: `docs/integration.md`, `README.md`, `packages/client-py/README.md`, `package.json`

**Interfaces:**
- Produces the command line `python notes.py [--data DIR] [--service PATH] add TEXT | ask QUESTION | learn`. Password from the `NOTES_PASSWORD` variable or a hidden prompt. Data defaults to `./notes-data`; the service to `packages/service/dist`.

- [ ] **Step 1: Write failing tests** (run as a subprocess; the packaged service when built, else skipped with that reason):
  - `test_notes`: `add "The boiler code is 4711 blue"` then `ask "boiler"` prints that text inside `## Reference memories`; `learn` prints a prompt with `## Lessons learned`; no file in the data folder contains `boiler` or the password.
  - `test_wrong_password`: exits 1 with `Wrong password.`, no traceback, and the vault still opens with the right one.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3: Write the sample**, about 120 lines, commented for a reader who is new to HyperSynapse. The random 32-byte vault key is stored XORed with `hashlib.scrypt(password, salt=16 random bytes, n=2**15, r=8, p=1, maxmem=64 MiB, dklen=32)`: the standard library has no AES, and a one-time mask from a fresh salt is sound for a random key. A wrong password gives a wrong key, which the vault refuses with `KEY_WRONG`. Write `key.json` before the vault is created, through a temporary file and `os.replace`. Say in a comment that losing this file loses the notes, and that an app with a crypto library should use AES-GCM. `learn` records one experience with a takeaway, sends `feedback(helpful=True)` until `recall` returns it in `lessons` (at most 5 times), and prints the prompt.
- [ ] **Step 4: Docs.** Guide: Python shown beside TypeScript in §2, a section "Using HyperSynapse from Python" (install from the folder, one dict or keywords, threads, `AsyncVault`, `from` needs the dict form, what the model/user split does in Python), and Python in §10. README: package row, `npm run test:py`, sample link. `"test:all"`: `npm test && npm run test:py`.
- [ ] **Step 5: Full check.** Everything on Python 3.14, then the same Python tests on 3.10 using python.org's portable 3.10 zip unpacked in `<scratch>\python310` (no installation; check its published checksum). `pip wheel --no-deps` of the package into scratch, and import it from there with `-I`. The TypeScript suites, typecheck, `npm run schema && npm run docs` → no unexpected diff.
- [ ] **Step 6:** Commit `feat: python sample app and guide`. Update the graph: `GRAPHIFY_OUT=<scratch>\hypersynapse-graph\graphify-out GRAPHIFY_BACKEND=none graphify update <repository>`.
