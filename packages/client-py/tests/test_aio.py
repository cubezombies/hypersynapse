import asyncio
import os
import signal
import subprocess
import sys
import threading
import time
import unittest
from concurrent.futures import Future
from types import SimpleNamespace
from unittest import mock

from hypersynapse_client import AsyncVault, VaultError, aio

from .helpers import ROOT, SERVICE, fresh_dir
from .test_process import FAKE, alive
from .test_vault import API, public


def options(name):
    return {**SERVICE, "vault_path": fresh_dir(name) / "vault.db", "app_id": "test"}


class Aio(unittest.IsolatedAsyncioTestCase):
    async def test_calls_side_by_side(self):
        async with AsyncVault.open(**options("aio")) as vault:
            self.assertEqual(public(vault.model_api), set(API["model"]))
            self.assertEqual(public(vault.user_api), set(API["user"]) | {"call"})
            items = await asyncio.gather(*(vault.model_api.write(kind="knowledge", title=f"note {i}", body="x", trust="trusted") for i in range(50)))
            self.assertEqual([i["memory"]["title"] for i in items], [f"note {i}" for i in range(50)])
            self.assertEqual({i["memory"]["trust"] for i in items}, {"untrusted"})
            given_up = asyncio.create_task(vault.user_api.export_vault(path=str(fresh_dir("export") / "vault.json")))
            await asyncio.sleep(0)  # it is on its way
            given_up.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await given_up
            self.assertEqual(len((await vault.user_api.call("memory.list", {"limit": 5}))["items"]), 5)
            pid = vault.pid()
        self.assertFalse(alive(pid))
        with self.assertRaises(VaultError):
            await vault.model_api.list()
        await vault.close()

    async def test_the_loop_runs_on_while_the_service_restarts(self):
        vault = await AsyncVault.open(**options("aio-restart"))
        try:
            pauses, over = [], False

            async def ticker():
                while not over:
                    start = time.perf_counter()
                    await asyncio.sleep(0.01)
                    pauses.append(time.perf_counter() - start)

            ticking = asyncio.create_task(ticker())
            old = vault.pid()
            os.kill(old, signal.SIGTERM)
            while vault.pid() == old:
                await asyncio.sleep(0.01)
            await asyncio.gather(*(vault.model_api.list() for _ in range(20)))
            over = True
            await ticking
            self.assertNotEqual(vault.pid(), old)
            self.assertLess(max(pauses), 0.2)
        finally:
            await vault.close()

    async def test_close_does_not_wait_for_calls_that_hang(self):
        d = fresh_dir("aio-close")
        (d / "plan.json").write_text('{"runs":["ok"]}')
        vault = await AsyncVault.open(**FAKE, vault_path=d / "plan.json", app_id="test")
        calls = [asyncio.create_task(vault.user_api.call("no answer")) for _ in range(20)]
        await asyncio.sleep(0.2)
        start = time.monotonic()
        await vault.close()
        results = await asyncio.gather(*calls, return_exceptions=True)
        self.assertLess(time.monotonic() - start, 6)
        self.assertTrue(all(isinstance(r, VaultError) for r in results))

    async def test_giving_up_on_open_leaves_no_service(self):
        o = options("aio-open")
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(AsyncVault.open(**o), 0.05)
        for _ in range(100):  # the vault is free again once that service has ended
            try:
                vault = await AsyncVault.open(**o)
                break
            except VaultError as error:
                self.assertEqual(error.code, 1004)
                await asyncio.sleep(0.1)
        await vault.close()

    async def test_a_call_during_close_does_not_block_the_loop(self):
        d = fresh_dir("aio-closing")
        (d / "plan.json").write_text('{"runs":["ok"]}')
        vault = await AsyncVault.open(**FAKE, vault_path=d / "plan.json", app_id="test")
        real = vault._vault.close
        vault._vault.close = lambda: (time.sleep(0.5), real())  # reflection that takes its time to stop
        closing = asyncio.create_task(vault.close())
        await asyncio.sleep(0.05)
        start = time.monotonic()
        with self.assertRaises(VaultError) as caught:
            await vault.user_api.call("no answer")
        self.assertEqual(caught.exception.data["reason"], "closed")
        self.assertLess(time.monotonic() - start, 0.2)
        await closing


class Threads(unittest.TestCase):
    def test_an_abandoned_call_does_not_hold_up_the_exit(self):
        d = fresh_dir("aio-exit")
        (d / "plan.json").write_text('{"runs":["ok"]}')
        code = f"""
import asyncio, sys
sys.path.insert(0, {str(ROOT / "packages/client-py")!r})
from hypersynapse_client import AsyncVault
async def main():
    vault = await AsyncVault.open(**{FAKE!r}, vault_path={str(d / "plan.json")!r}, app_id="test", request_timeout=20)
    try: await asyncio.wait_for(vault.user_api.call("no answer"), 0.2)
    except asyncio.TimeoutError: pass
asyncio.run(main())
"""
        start = time.monotonic()
        self.assertEqual(subprocess.run([sys.executable, "-c", code], timeout=60).returncode, 0)
        self.assertLess(time.monotonic() - start, 8)

    def test_an_answer_at_the_last_moment_counts(self):
        class Late(Future):
            def result(self, timeout=None):
                if not self.done():
                    self.set_result("just in time")
                    raise aio.WaitTimeout
                return super().result(timeout)

        def schedule(coroutine, loop):
            coroutine.close()
            return Late()

        with mock.patch.object(asyncio, "run_coroutine_threadsafe", schedule):
            self.assertEqual(aio._on_loop(None, lambda: None)(threading.Event()), "just in time")

    def test_a_vault_that_opened_too_late_is_closed_elsewhere(self):
        future, closed = Future(), threading.Event()
        me = threading.get_ident()
        where = []
        future.set_result(SimpleNamespace(close=lambda: (where.append(threading.get_ident()), closed.set())))
        aio._close_late(future)
        self.assertTrue(closed.wait(2))
        self.assertNotEqual(where, [me])
