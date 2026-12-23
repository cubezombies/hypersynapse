"""The same vault for apps built on asyncio."""
from __future__ import annotations

import asyncio
import inspect
import queue
import threading
from concurrent.futures import Future, TimeoutError as WaitTimeout
from typing import Any, Awaitable, Callable, Generator, Mapping

from .process import _internal
from .reflection import Reflection
from .vault import Vault, build_apis, create_vault

_WORKERS = 8


def _work(future: Future, function: Callable, args: tuple) -> None:
    if not future.set_running_or_notify_cancel():
        return
    try:
        result = function(*args)
    except BaseException as error:
        future.set_exception(error)
    else:
        future.set_result(result)


def _in_thread(function: Callable, *args: Any) -> Future:
    future: Future = Future()
    threading.Thread(target=_work, args=(future, function, args), name="hypersynapse-aside", daemon=True).start()
    return future


class _Workers:
    """A few threads that run calls. Unlike those of ThreadPoolExecutor they never hold up the end of the app."""

    def __init__(self) -> None:
        self._jobs: queue.SimpleQueue[tuple[Future, Callable, tuple] | None] = queue.SimpleQueue()
        for _ in range(_WORKERS):
            threading.Thread(target=self._run, name="hypersynapse-call", daemon=True).start()

    def _run(self) -> None:
        while (job := self._jobs.get()) is not None:
            _work(*job)

    def submit(self, function: Callable, *args: Any) -> Future:
        future: Future = Future()
        self._jobs.put((future, function, args))
        return future

    def close(self) -> None:
        for _ in range(_WORKERS):
            self._jobs.put(None)


def _on_loop(loop: asyncio.AbstractEventLoop, function: Callable) -> Callable:
    """`function`, plain or async, as something a thread can call: it runs on the loop, and is cancelled with the task."""
    async def run(*args: Any) -> Any:
        result = function(*args)
        return await result if inspect.isawaitable(result) else result

    def call(cancelled: threading.Event, *args: Any) -> Any:
        future = asyncio.run_coroutine_threadsafe(run(*args), loop)
        while True:
            try:
                return future.result(0.1)
            except WaitTimeout:
                if future.done():
                    return future.result()  # the answer came just now, or the timeout is the function's own
                if cancelled.is_set():
                    future.cancel()
                    raise

    return call


class AsyncReflection:
    """See `Reflection`. `active()` returns at once; `stop()` is awaited."""

    def __init__(self, reflection: Reflection) -> None:
        self._reflection = reflection

    def active(self) -> None:
        """The user is here: stop at once and start the idle time over. Call it as often as you like."""
        self._reflection.active()

    async def stop(self) -> None:
        """End it for good. Waits at most a second."""
        await asyncio.wrap_future(_in_thread(self._reflection.stop))


class _Opening:
    """What `AsyncVault.open` returns: await it, or use it in `async with`."""

    def __init__(self, opening: Callable[[], Awaitable[AsyncVault]]) -> None:
        self._opening = opening
        self._vault: AsyncVault | None = None

    def __await__(self) -> Generator[Any, None, AsyncVault]:
        return self._opening().__await__()

    async def __aenter__(self) -> AsyncVault:
        self._vault = await self
        return self._vault

    async def __aexit__(self, *_: Any) -> None:
        await self._vault.close()


class AsyncVault:
    """`Vault` with every API method and `close()` awaitable. The calls run on threads of the vault's own."""

    def __init__(self, vault: Vault) -> None:
        self._vault = vault
        self._workers = workers = _Workers()
        self._closed = False

        async def call(method: str, params: Any) -> Any:
            if self._closed:
                raise _internal("the vault is closed", "closed")
            return await asyncio.wrap_future(workers.submit(vault._process.call, method, params))

        self.model_api, self.user_api = build_apis(call)

    @classmethod
    def open(cls, **options: Any) -> _Opening:
        """Open a vault, with the options of `create_vault`: `await AsyncVault.open(...)` or `async with AsyncVault.open(...)`."""
        async def opening() -> AsyncVault:
            future = _in_thread(lambda: create_vault(**options))
            try:
                return cls(await asyncio.wrap_future(future))
            except BaseException:
                future.add_done_callback(_close_late)  # given up on: it must not stay open
                raise

        return _Opening(opening)

    @property
    def info(self) -> dict[str, Any]:
        """What the service said when it opened the vault."""
        return self._vault.info

    def pid(self) -> int | None:
        """The service's process id. It changes after a restart, and is None while the service is down."""
        return self._vault.pid()

    def start_reflection(self, *, ask: Callable[[str], Any], embed: Callable[[str], Any] | None = None,
                         may_run: Callable[[], Any] | None = None) -> AsyncReflection:
        """Let the app's model go over the vault while the user is away. See `Vault.start_reflection`.

        `ask(prompt)`, `embed(text)` and `may_run()` run on this event loop and may be async. `ask` is cancelled when the
        user is back.
        """
        return self._start_reflection(ask=ask, embed=embed, may_run=may_run)

    def _start_reflection(self, *, ask: Callable, embed: Callable | None = None, may_run: Callable | None = None, **more: Any) -> AsyncReflection:
        loop = asyncio.get_running_loop()
        asking = _on_loop(loop, ask)
        aside: dict[str, Callable] = {"ask": lambda prompt, cancelled: asking(cancelled, prompt)}
        if embed:
            embedding = _on_loop(loop, embed)
            aside["embed"] = lambda text, cancelled: embedding(cancelled, text)
        if may_run:
            asked = _on_loop(loop, may_run)
            aside["may_run"] = asked
        return AsyncReflection(self._vault._start_reflection(**aside, _cancellable=True, **more))

    async def close(self) -> None:
        """End reflection and the service. Calls still waiting fail. Does nothing the second time."""
        self._closed = True
        try:
            # Not by a worker: all of them may be waiting for what this is about to end.
            await asyncio.wrap_future(_in_thread(self._vault.close))
        finally:
            self._workers.close()

    async def __aenter__(self) -> AsyncVault:
        return self

    async def __aexit__(self, *_: Any) -> None:
        await self.close()


def _close_late(future: Future[Vault]) -> None:
    if not future.cancelled() and future.exception() is None:
        _in_thread(future.result().close)  # this may run on the event loop
