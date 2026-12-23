"""Lets the app's own model go over the vault while the user is away."""
from __future__ import annotations

import math
import threading
import time
from datetime import datetime
from typing import Any, Callable, Mapping

from .errors import ERROR_CODES, VaultError
from .prompt import read_answer, reflection_prompt

_LONGEST = 15 * 60.0  # how long a task lasts
_MARGIN = 10.0  # give up a little before, so that it can still be given back
_EMBED = 30.0
_UNUSABLE_IN_A_ROW = 3


class _Interrupted(Exception):
    """The user is back, or it is over: whoever began before that does nothing more."""


class _Failed(Exception):
    """The app's function raised, or took too long."""


class _Stopped(Exception):
    """The user pressed Stop in the vault window."""


class Reflection:
    """Waits for the user to be away, then works through tasks one at a time. Never raises into the app."""

    def __init__(self, model: Any, user: Any, ask: Callable, embed: Callable | None, may_run: Callable | None,
                 on_stop: Callable[[], None] | None, minute: float, watch: float, now: Callable[[], float]) -> None:
        self._model, self._user = model, user
        self._ask, self._embed, self._may_run, self._on_stop = ask, embed, may_run, on_stop
        self._minute, self._watch, self._now = minute, watch, now
        self._changed = threading.Condition()
        self._epoch = 0  # goes up whenever what runs must stop
        self._last_active = now()
        self._running = False
        self._rested = False  # a session ended by itself: the next one needs the user to have been back
        self._over = False  # nothing more will run
        self._ended = False  # stop() was called
        self._cancelled: threading.Event | None = None
        self._thread = threading.Thread(target=self._run, name="hypersynapse-reflection", daemon=True)
        self._thread.start()

    def active(self) -> None:
        """The user is here: stop at once and start the idle time over. Call it as often as you like."""
        with self._changed:
            if self._over:
                return
            self._last_active = self._now()
            self._rested = False
            if self._running:
                self._interrupt()

    def stop(self) -> None:
        """End it for good. Waits at most a second."""
        with self._changed:
            on_stop = None
            if not self._ended:
                self._ended = self._over = True
                self._interrupt()
                on_stop, self._on_stop = self._on_stop, None
        if threading.current_thread() is not self._thread:
            self._thread.join(1)
        if on_stop:
            on_stop()

    def _interrupt(self) -> None:
        self._epoch += 1
        self._running = False
        if self._cancelled:
            self._cancelled.set()
        self._changed.notify_all()

    def _slept(self, then: float) -> bool:
        """Whether the time since `then` has a hole in it: the computer slept, or its clock was set."""
        gap = self._now() - then
        return gap > 3 * self._minute + 2 or gap < 0

    def _check(self, mine: int) -> None:
        if self._epoch != mine:
            raise _Interrupted

    def _rest(self, mine: int) -> bool:
        """Wait a while during a session. False when someone woke the computer meanwhile: they are here."""
        then = self._now()
        with self._changed:
            self._changed.wait_for(lambda: self._epoch != mine, self._minute)
            self._check(mine)
        return not self._slept(then)

    def _within(self, mine: int, seconds: float, work: Callable[[threading.Event], Any], session_id: str | None = None) -> Any:
        """What `work` returns. It runs on a thread of its own, so that it can be left behind; its late result is dropped."""
        cancelled = threading.Event()
        done: list[tuple[bool, Any]] = []

        def run() -> None:
            try:
                result = (True, work(cancelled))
            except BaseException as error:
                result = (False, error)
            with self._changed:
                done.append(result)
                self._changed.notify_all()

        with self._changed:
            self._check(mine)
            self._cancelled = cancelled
        threading.Thread(target=run, name="hypersynapse-reflection-app", daemon=True).start()
        end = time.monotonic() + seconds
        try:
            while True:
                with self._changed:
                    left = end - time.monotonic()
                    self._changed.wait_for(lambda: done or self._epoch != mine, max(0.0, min(left, self._watch)))
                    self._check(mine)
                    if done:
                        break
                if time.monotonic() >= end:
                    raise _Failed("took too long")
                if session_id and not self._still_wanted(session_id):
                    raise _Stopped
        finally:
            cancelled.set()
            with self._changed:
                self._cancelled = None
        fine, value = done[0]
        if not fine:
            raise _Failed(str(value))
        return value

    def _still_wanted(self, session_id: str) -> bool:
        try:
            status = self._user.reflection_status()
        except VaultError:
            return True
        return bool(status["running"]) and status["sessionId"] == session_id

    def _give_back(self, task: Mapping[str, Any], why: str) -> None:
        try:
            self._model.release_reflection(taskId=task["id"], why=why)
        except VaultError:
            pass  # it runs out by itself

    def _vector(self, mine: int, answer: Mapping[str, Any]) -> dict[str, Any] | None:
        if not self._embed or answer["type"] not in ("lesson", "skill"):
            return None
        try:
            text = f"{answer.get('title')}\n{answer.get('body')}"
            result = self._within(mine, _EMBED, lambda cancelled: self._embed(text, cancelled))
            vector = [float(x) for x in result["vector"]]
            model = result["modelId"]
        except (_Failed, LookupError, TypeError, ValueError, OverflowError):
            return None
        return {"modelId": model, "vector": vector} if isinstance(model, str) and model and vector and all(map(math.isfinite, vector)) else None

    def _task(self, mine: int, task: Mapping[str, Any]) -> str | None:
        """Work on one task. Returns what became of the answer, or None when the session is over."""
        prompt = reflection_prompt(task)
        until = datetime.fromisoformat(task["expiresAt"].replace("Z", "+00:00")).timestamp()
        try:
            reply = self._within(mine, min(_LONGEST, until - time.time()) - _MARGIN, lambda cancelled: self._ask(prompt, cancelled), task["sessionId"])
        except _Failed:
            self._give_back(task, "model_error")
            return None
        except _Stopped:
            return None
        answer = read_answer(reply)
        if not answer:
            self._give_back(task, "unusable")
            return "refused"
        embedding = self._vector(mine, answer)
        with self._changed:
            self._check(mine)
        return self._model.answer_reflection(taskId=task["id"], answer=answer, **({"embedding": embedding} if embedding else {}))["stored"]

    def _session(self, mine: int) -> bool:
        """One stretch of idleness. False when the computer was woken during it."""
        session: dict[str, Any] = {}
        unusable = 0
        while True:
            if self._may_run:
                try:
                    may = self._within(mine, _EMBED, self._may_run) is True
                except _Failed:
                    may = False
                if not may:
                    if not self._rest(mine):
                        return False
                    continue
            offered = self._model.next_reflection(**session)
            task = offered["task"]
            if not task:
                if offered["reason"] not in ("busy", "off"):
                    return True
                if not self._rest(mine):
                    return False
                continue
            session = {"sessionId": task["sessionId"]}
            try:
                stored = self._task(mine, task)
            except _Interrupted:
                self._give_back(task, "closing" if self._over else "user_active")
                raise
            if stored is None:
                return True
            unusable = unusable + 1 if stored == "refused" else 0
            if unusable >= _UNUSABLE_IN_A_ROW:
                return True

    def _begin(self, idle_minutes: float) -> bool:
        with self._changed:
            if self._over or self._now() - self._last_active < idle_minutes * self._minute:
                return False
            self._running = True
            return True

    def _run(self) -> None:
        last = self._now()
        while True:
            with self._changed:
                if self._changed.wait_for(lambda: self._over, self._minute):
                    return
                mine = self._epoch
                if self._slept(last):  # whoever woke it is here
                    self._last_active = self._now()
                waiting = self._rested or self._now() - self._last_active < min(60.0, self._minute)
            last = self._now()
            if waiting:
                continue
            woken = False
            try:
                values = {s["key"]: s["value"] for s in self._model.settings()["items"]}
                if values.get("reflection.enabled") is not True or not self._begin(values["reflection.idleMinutes"]):
                    continue
                woken = not self._session(mine)
            except _Interrupted:
                pass
            except Exception as error:
                # A service from before 1.5.0 will never have it.
                if isinstance(error, VaultError) and error.code == ERROR_CODES["METHOD_NOT_FOUND"]:
                    self._over = True
            with self._changed:
                self._running = False
                if self._epoch == mine:
                    self._rested = not woken
                    if woken:
                        self._last_active = self._now()
            last = self._now()


def run_reflection(model: Any, user: Any, *, ask: Callable, embed: Callable | None = None, may_run: Callable | None = None,
                   on_stop: Callable[[], None] | None = None, _minute: float = 60.0, _watch: float = 5.0,
                   _now: Callable[[], float] = time.time, _cancellable: bool = False) -> Reflection:
    """`Vault.start_reflection` without the vault. `_cancellable`: embed and may_run take `cancelled` too; the rest are for tests."""
    if not _cancellable:
        plain_embed, plain_may_run = embed, may_run
        embed = plain_embed and (lambda text, _: plain_embed(text))
        may_run = plain_may_run and (lambda _: plain_may_run())
    return Reflection(model, user, ask, embed, may_run, on_stop, _minute, _watch, _now)
