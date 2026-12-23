"""Starts the HyperSynapse service, keeps it running, and sends it requests from any thread."""
from __future__ import annotations

import json
import os
import queue
import re
import subprocess
import threading
import time
from typing import Any, Callable, Mapping, Sequence, Union

from .errors import ERROR_CODES, LINE_MAX_BYTES, PROTOCOL_VERSION, VaultError

Key = Union[bytes, bytearray, memoryview, str]
_WINDOW = 60.0  # restarts are counted within this many seconds
_REPAIR_MOST = 900.0  # a repair of the vault that takes longer than this many seconds no longer holds up a timeout
_HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def key_hex(key: Key | None) -> str | None:
    """The key as the service expects it, or None for a vault without one. The error never shows the key."""
    if key is None:
        return None
    if isinstance(key, (bytes, bytearray, memoryview)):
        text = bytes(key).hex()
    else:
        text = key.lower() if isinstance(key, str) else ""
    if not re.fullmatch(r"[0-9a-f]{64}", text):
        raise VaultError(ERROR_CODES["INVALID_PARAMS"], "a vault key is 32 bytes, or 64 hex characters")
    return text


def _internal(message: str, reason: str, **more: Any) -> VaultError:
    return VaultError(ERROR_CODES["INTERNAL"], message, {"reason": reason, **more})


def _encode(message: Mapping[str, Any]) -> bytes:
    try:
        try:
            return json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        except UnicodeEncodeError:  # half of a character pair: JSON can still say it in ASCII
            return json.dumps(message, allow_nan=False, separators=(",", ":")).encode("ascii")
    except (TypeError, ValueError, RecursionError) as error:
        raise VaultError(ERROR_CODES["INVALID_PARAMS"], f"the request cannot be written as JSON: {error}") from None


class _Waiter:
    __slots__ = ("done", "result", "error")

    def __init__(self) -> None:
        self.done = threading.Event()
        self.result: Any = None
        self.error: VaultError | None = None


class _Child:
    """One running service: a thread writes to it, one reads its answers and one its log."""

    def __init__(self, process: subprocess.Popen, log: Callable[[str], None], ended: Callable[["_Child"], None],
                 repair: Callable[[str], None]) -> None:
        self.process = process
        self.gone = False
        self._log = log
        self._ended = ended
        self._on_repair = repair
        self._repair_began: float | None = None
        self._repair_ended: float | None = 0.0  # None while it repairs its vault
        self._lock = threading.Lock()
        self._next_id = 1
        self._pending: dict[int, _Waiter] = {}
        self._fatal: VaultError | None = None
        # Written by a thread of its own: a service that stops reading must not block a call beyond its timeout.
        self._outbox: queue.SimpleQueue[bytes | None] = queue.SimpleQueue()

    def run(self) -> None:
        for name, work in (("write", self._write), ("log", self._read_log), ("read", self._read)):
            threading.Thread(target=work, name=f"hypersynapse-{name}", daemon=True).start()

    def send(self, line: bytes) -> None:
        self._outbox.put(line + b"\n")

    def request(self, method: str, params: Mapping[str, Any] | None, timeout: float) -> Any:
        waiter = _Waiter()
        with self._lock:
            number = self._next_id
            self._next_id += 1
        line = _encode({"jsonrpc": "2.0", "id": number, "method": method, "params": {} if params is None else params})
        if len(line) > LINE_MAX_BYTES:
            raise VaultError(ERROR_CODES["REQUEST_TOO_LARGE"], f"{method} request is {len(line)} bytes, over the {LINE_MAX_BYTES}-byte limit; "
                             "send fewer items per call", {"bytes": len(line), "limit": LINE_MAX_BYTES})
        with self._lock:
            if self.gone:
                raise self._why()
            self._pending[number] = waiter
        try:
            self.send(line)
            began = time.monotonic()
            while not waiter.done.wait(self.patience(began, timeout)):
                if self.patience(began, timeout) > 0:
                    continue
                raise _internal(f"{method} timed out after {timeout:g} s", "timeout")
        finally:
            with self._lock:
                self._pending.pop(number, None)
        if waiter.error:
            raise waiter.error
        return waiter.result

    def patience(self, began: float, timeout: float) -> float:
        """How long to wait before looking again, or 0 when a wait that began then is over. A repair stops the clock."""
        now = time.monotonic()
        started, ended = self._repair_began, self._repair_ended
        if started is not None:
            most = started + _REPAIR_MOST
            if ended is None and now < most:
                return min(1.0, most - now)
            began = max(began, most if ended is None else min(ended, most))
        return max(0.0, began + timeout - now)

    def _repairing(self, now: bool) -> None:
        if now == (self._repair_ended is None):
            return
        if now:
            self._repair_began, self._repair_ended = time.monotonic(), None
        else:
            self._repair_ended = time.monotonic()
        self._on_repair("started" if now else "finished")

    def kill(self) -> None:
        try:
            self.process.kill()
        except OSError:
            pass  # it has ended already

    def _why(self) -> VaultError:
        if self._fatal:
            return VaultError(self._fatal.code, self._fatal.message, self._fatal.data)
        return _internal("the vault service exited", "service exited", code=self.process.poll())

    def _write(self) -> None:
        stream = self.process.stdin
        try:
            while (line := self._outbox.get()) is not None:
                stream.write(line)
                stream.flush()
        except (OSError, ValueError):
            pass  # it has ended: the reading thread reports it
        try:
            stream.close()
        except OSError:
            pass

    def _read_log(self) -> None:
        with self.process.stderr as stream:
            for line in stream:
                self._log(line.decode("utf-8", "replace").rstrip("\r\n"))

    def _read(self) -> None:
        with self.process.stdout as stream:
            for line in stream:
                try:
                    message = json.loads(line)
                except (ValueError, RecursionError):
                    self._log(f"unparseable line from service: {line[:200].decode('utf-8', 'replace').rstrip()}")
                    continue
                if isinstance(message, dict):
                    self._take(message)
        self.process.wait()
        self._outbox.put(None)
        with self._lock:
            self.gone = True
            left = list(self._pending.values())
            self._pending.clear()
        for waiter in left:
            waiter.error = self._why()
            waiter.done.set()
        self._repairing(False)
        self._ended(self)

    def _take(self, message: dict[str, Any]) -> None:
        fatal = message.get("fatal")
        if isinstance(fatal, dict):
            self._fatal = VaultError(fatal.get("code", ERROR_CODES["INTERNAL"]), fatal.get("message", "the service could not open the vault"), fatal.get("data"))
            self.kill()  # nothing will ever talk to it; the end of its output fails whoever waits
            return
        if message.get("method") == "repair" and "id" not in message:
            params = message.get("params")
            self._repairing(isinstance(params, dict) and params.get("state") == "started")
            return
        number = message.get("id")
        if type(number) is not int:
            return
        with self._lock:
            waiter = self._pending.pop(number, None)
        if waiter is None:
            return
        error = message.get("error")
        if isinstance(error, dict):
            waiter.error = VaultError(error.get("code", ERROR_CODES["INTERNAL"]), str(error.get("message", "")), error.get("data"))
        else:
            waiter.result = message.get("result")
        waiter.done.set()


class VaultProcess:
    """One vault's service. It is started again after an unexpected end. Every method may be called from any thread.

    `key` encrypts the vault: 32 bytes, or 64 hex characters. It is kept in memory for restarts and sent only over the
    service's standard input. A lost key cannot be recovered.
    `defaults` are the app's defaults for this vault's settings; they never replace a value the user chose.
    `on_log` gets the service's log lines, one at a time, on a thread of its own.
    `on_repair` hears "started" when the vault was damaged and is being repaired, which can take minutes for a large one, and
    "finished" when that is over, whether or not it worked. Calls wait meanwhile and do not time out. Same thread as `on_log`.
    """

    def __init__(self, *, command: str | os.PathLike, args: Sequence[str] = (), vault_path: str | os.PathLike, app_id: str,
                 key: Key | None = None, request_timeout: float = 30.0, max_restarts: int = 3,
                 on_log: Callable[[str], None] | None = None, defaults: Mapping[str, Any] | None = None,
                 cwd: str | os.PathLike | None = None, on_repair: Callable[[str], None] | None = None) -> None:
        secret = key_hex(key)
        # Absolute, because `cwd` would change what a relative path means.
        self._command = [os.fspath(command), *args, "--vault", os.path.abspath(os.fspath(vault_path)), "--app", app_id,
                         *(["--key-stdin"] if secret else [])]
        # In a closure and not in an attribute, so that neither repr() nor vars() can show the key.
        self._send_key = (lambda child: child.send(_encode({"key": secret}))) if secret else None
        self._timeout = request_timeout
        self._max_restarts = max_restarts
        self._defaults = dict(defaults or {})
        self._cwd = cwd
        self._changed = threading.Condition()
        self._state = "new"  # new, starting, ready, restarting, down or closed
        self._child: _Child | None = None
        self._restarts: list[float] = []
        self._logs: queue.SimpleQueue[tuple[Callable[[str], None], str] | None] | None = None
        self._on_log = on_log
        self._on_repair = on_repair
        self._log_thread: threading.Thread | None = None
        if on_log or on_repair:
            self._logs = queue.SimpleQueue()
            self._log_thread = threading.Thread(target=self._deliver_logs, name="hypersynapse-on-log", daemon=True)
        self.info: dict[str, Any] = {}

    def start(self) -> None:
        """Start the service and open the vault. Raises VaultError when it cannot."""
        with self._changed:
            if self._state == "closed":
                raise _internal("the vault is closed", "closed")
            if self._state != "new":
                raise _internal("the vault was started already", "started")
            self._state = "starting"
        if self._log_thread:
            self._log_thread.start()
        try:
            self._spawn()
        except BaseException:
            with self._changed:
                if self._state != "closed":
                    self._state = "down"
                self._changed.notify_all()
            raise

    def pid(self) -> int | None:
        """The service's process id. It changes after a restart, and is None while the service is down."""
        child = self._child
        return child.process.pid if child and not child.gone else None

    def call(self, method: str, params: Mapping[str, Any] | None = None) -> Any:
        """Send one request and return its result. While the service restarts, this waits for it."""
        with self._changed:
            began = time.monotonic()
            while not self._changed.wait_for(lambda: self._state not in ("starting", "restarting"), self._patience(began)):
                if self._patience(began) > 0:
                    continue
                raise _internal(f"{method} timed out after {self._timeout:g} s", "timeout")
            if self._state == "closed":
                raise _internal("the vault is closed", "closed")
            if self._state != "ready":
                raise _internal("the vault service is down", "service down")
            child = self._child
        return child.request(method, params, self._timeout)

    def close(self) -> None:
        """End the service, by force if it has not ended after 2 seconds. Does nothing the second time."""
        with self._changed:
            if self._state == "closed":
                return
            self._state = "closed"
            child = self._child
            self._changed.notify_all()
        if child and not child.gone:
            child.send(_encode({"jsonrpc": "2.0", "id": 0, "method": "shutdown", "params": {}}))
            try:
                child.process.wait(2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.process.wait()
        if self._logs:
            self._logs.put(None)
            if self._log_thread.is_alive() and threading.current_thread() is not self._log_thread:
                self._log_thread.join(1)

    def _log(self, line: str) -> None:
        if self._on_log:
            self._logs.put((self._on_log, line))

    def _repair(self, state: str) -> None:
        if self._on_repair:
            self._logs.put((self._on_repair, state))

    def _patience(self, began: float) -> float:
        child = self._child
        return child.patience(began, self._timeout) if child else max(0.0, began + self._timeout - time.monotonic())

    def _deliver_logs(self) -> None:
        while (item := self._logs.get()) is not None:
            try:
                item[0](item[1])
            except Exception:  # the app's own trouble: it must not end the vault
                pass

    def _spawn(self) -> None:
        """Start one service and shake hands. Returns when it is ready; leaves nothing running when it raises."""
        try:
            process = subprocess.Popen(self._command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       cwd=self._cwd, creationflags=_HIDDEN)
        except (OSError, ValueError) as error:
            raise _internal(f"the service could not be started: {error}", "spawn failed") from None
        child = _Child(process, self._log, self._on_end, self._repair)
        try:
            child.run()
            with self._changed:
                if self._state == "closed":
                    raise _internal("the vault is closed", "closed")
                self._child = child
            if self._send_key:
                self._send_key(child)
            info = child.request("hello", {"clientProtocol": PROTOCOL_VERSION}, self._timeout) or {}
            # A service from before 1.3.0 ignores the key and would keep the vault readable.
            if self._send_key and not info.get("encrypted"):
                raise _internal(f"this HyperSynapse service ({info.get('serviceVersion')}) cannot encrypt a vault; update it", "no encryption")
            if self._defaults:
                try:
                    child.request("settings.defaults", {"values": self._defaults}, self._timeout)
                except VaultError as error:
                    # A vault that cannot take them (read-only, say) still opens: the defaults are a preference.
                    self._log(f"hypersynapse: host defaults were not applied: {error}")
            with self._changed:
                if self._state == "closed":
                    raise _internal("the vault is closed", "closed")
                if child.gone:
                    raise _internal("the vault service exited during startup", "service exited")
                self.info = info
                self._state = "ready"
                self._changed.notify_all()
        except BaseException:
            child.kill()
            raise

    def _on_end(self, child: _Child) -> None:
        """Runs on the reading thread of a service that has ended. Starts it again when nobody asked for that end."""
        with self._changed:
            if self._child is not child:
                return
            self._child = None
            if self._state != "ready":
                return  # whoever is starting it sees the failure
            self._state = "restarting"
        while True:
            with self._changed:
                if self._state == "closed":
                    return
                now = time.monotonic()
                self._restarts = [t for t in self._restarts if now - t < _WINDOW]
                if len(self._restarts) >= self._max_restarts:
                    self._state = "down"
                    self._changed.notify_all()
                    break
                self._restarts.append(now)
                if self._changed.wait_for(lambda: self._state == "closed", 0.25 * len(self._restarts)):
                    return
            try:
                return self._spawn()
            except VaultError as error:
                self._log(f"[client] the vault service did not start again: {error}")
            except Exception as error:  # no thread to be had, say: whoever waits must hear of it
                with self._changed:
                    if self._state != "closed":
                        self._state = "down"
                    self._changed.notify_all()
                self._log(f"[client] the vault service could not be started again: {error}")
                return
        self._log("[client] the vault service keeps exiting; it stays down")
