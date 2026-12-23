"""The same vault for apps built on asyncio."""
from __future__ import annotations

import asyncio
import inspect
import threading
from concurrent.futures import Future, ThreadPoolExecutor, TimeoutError as WaitTimeout
from typing import Any, Awaitable, Callable, Generator, Mapping

from .reflection import Reflection
from .vault import Vault, build_apis, create_vault

_WORKERS = 8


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
                    raise  # its own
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
        await _aside(self._reflection.stop)


async def _aside(function: Callable[[], Any]) -> Any:
    """Run it on a thread of its own: the vault's workers may all be waiting for what it is about to end."""
    pool = ThreadPoolExecutor(1, "engram-close")
    try:
        return await asyncio.get_running_loop().run_in_executor(pool, function)
    finally:
        pool.shutdown(wait=False)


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

    def __init__(self, vault: Vault, pool: ThreadPoolExecutor) -> None:
        self._vault = vault
        self._pool = pool
        self._closed = False

        async def call(method: str, params: Any) -> Any:
            if self._closed:  # no more threads: the vault itself says so, at once
                return vault._process.call(method, params)
            return await asyncio.get_running_loop().run_in_executor(pool, vault._process.call, method, params)

        self.model_api, self.user_api = build_apis(call)

    @classmethod
    def open(cls, **options: Any) -> _Opening:
        """Open a vault, with the options of `create_vault`: `await AsyncVault.open(...)` or `async with AsyncVault.open(...)`."""
        async def opening() -> AsyncVault:
            pool = ThreadPoolExecutor(_WORKERS, "engram-call")
            future = pool.submit(create_vault, **options)
            try:
                return cls(await asyncio.wrap_future(future), pool)
            except BaseException:
                future.add_done_callback(_close_late)  # given up on: it must not stay open
                pool.shutdown(wait=False)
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
        never = threading.Event()
        asking = _on_loop(loop, ask)
        aside: dict[str, Callable] = {"ask": lambda prompt, cancelled: asking(cancelled, prompt)}
        if embed:
            embedding = _on_loop(loop, embed)
            aside["embed"] = lambda text: embedding(never, text)
        if may_run:
            asked = _on_loop(loop, may_run)
            aside["may_run"] = lambda: asked(never)
        return AsyncReflection(self._vault._start_reflection(**aside, **more))

    async def close(self) -> None:
        """End reflection and the service. Calls still waiting fail. Does nothing the second time."""
        self._closed = True
        try:
            await _aside(self._vault.close)
        finally:
            self._pool.shutdown(wait=False)

    async def __aenter__(self) -> AsyncVault:
        return self

    async def __aexit__(self, *_: Any) -> None:
        await self.close()


def _close_late(future: Future[Vault]) -> None:
    if not future.cancelled() and future.exception() is None:
        future.result().close()
