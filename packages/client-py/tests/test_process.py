import json
import os
import subprocess
import sys
import textwrap
import threading
import time
import unittest
from unittest import mock

from hypersynapse_client import VaultError, VaultProcess
from hypersynapse_client.process import key_hex

from .helpers import ROOT, SERVICE, fresh_dir, wait_until

FAKE = {"command": SERVICE["command"], "args": [str(ROOT / "packages/client-ts/test/fixtures/fake-service.mjs")]}
KEY = "ab" * 32


def alive(pid: int) -> bool:
    if os.name == "nt":
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"], capture_output=True, text=True).stdout
        return f'"{pid}"' in out
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class Base(unittest.TestCase):
    def make(self, *, cls=VaultProcess, **options):
        process = cls(**{"app_id": "test", **options})
        self.addCleanup(process.close)
        return process

    def real(self, name="vault", path=None, **options):
        process = self.make(**SERVICE, vault_path=path or fresh_dir(name) / "vault.db", **options)
        process.start()
        return process

    def fake(self, runs, **options):
        plan = fresh_dir("fake") / "plan.json"
        plan.write_text(json.dumps({"runs": runs}))
        return self.make(**FAKE, vault_path=plan, **options)

    def script(self, code, **options):
        """A service written as a few lines of Python."""
        file = fresh_dir("script") / "service.py"
        file.write_text(textwrap.dedent(code))
        return self.make(command=sys.executable, args=[str(file)], vault_path=file.with_name("vault.db"), **options)

    def raises(self, call, *, code=None, reason=None):
        with self.assertRaises(VaultError) as caught:
            call()
        if code is not None:
            self.assertEqual(caught.exception.code, code)
        if reason is not None:
            self.assertEqual((caught.exception.data or {}).get("reason"), reason)
        return caught.exception


class Supervision(Base):
    def test_restart_waits_for_the_next_start(self):
        p = self.fake(["ok", "crash", "ok"])
        p.start()
        self.raises(lambda: p.call("boom"), reason="service exited")
        self.assertEqual(p.call("ping"), {"run": 2})

    def test_gives_up_after_too_many(self):
        p = self.fake(["ok"], max_restarts=2)
        p.start()
        for _ in range(3):
            self.raises(lambda: p.call("boom"), reason="service exited")
        self.raises(lambda: p.call("ping"), reason="service down")
        start = time.monotonic()
        self.raises(lambda: p.call("ping"), reason="service down")
        self.assertLess(time.monotonic() - start, 0.2)
        self.assertIsNone(p.pid())

    def test_silent_service_is_killed(self):
        p = self.fake(["silent"], request_timeout=1.0)
        seen = []
        watcher = threading.Thread(target=lambda: wait_until(lambda: p.pid() and not seen and seen.append(p.pid()) is None))
        watcher.start()
        self.raises(p.start, reason="timeout")
        watcher.join()
        self.assertTrue(wait_until(lambda: not alive(seen[0]), 3))

    def test_a_service_that_reads_nothing_cannot_block_a_call(self):
        p = self.script("""
            import sys, time, json
            hello = json.loads(sys.stdin.readline())
            print(json.dumps({"id": hello["id"], "result": {}}), flush=True)
            time.sleep(60)
        """, request_timeout=2.0)
        p.start()
        start = time.monotonic()
        self.raises(lambda: p.call("write", {"body": "x" * 900_000}), reason="timeout")
        self.raises(lambda: p.call("ping"), reason="timeout")
        self.assertLess(time.monotonic() - start, 6)

    def test_missing_program_and_refused_vault(self):
        d = fresh_dir("missing")
        p = self.make(command=d / "nothing.exe", vault_path=d / "vault.db")
        self.assertIn("could not be started", self.raises(p.start, reason="spawn failed").message)
        self.raises(lambda: p.call("ping"))
        p = self.script("""print('{"fatal":{"code":1010,"message":"not a vault","data":{"reason":"damaged"}}}', flush=True)""")
        self.assertEqual(self.raises(p.start, code=1010, reason="damaged").message, "not a vault")

    def test_odd_lines_do_no_harm(self):
        logs = []
        p = self.script(r"""
            import sys, json
            out = sys.stdout.buffer
            sys.stderr.buffer.write(b"bad \xff byte\nlast line without an end"); sys.stderr.flush()
            for line in sys.stdin:
                m = json.loads(line)
                out.write(b'garbage\n[]\n7\nnull\n{"id":"x"}\n{"id":999}\n{"id":[]}\n\xff\xfe\n')
                out.write(json.dumps({"id": m["id"], "result": {"text": "a\u2028b\x85c"}}, ensure_ascii=False).encode() + b"\n"); out.flush()
        """, on_log=logs.append)
        p.start()
        self.assertEqual(p.call("ping"), {"text": "a\u2028b\x85c"})
        p.close()
        self.assertIn("last line without an end", logs)
        self.assertTrue(any("garbage" in line for line in logs))

    def test_old_service_with_a_key_is_refused(self):
        p = self.script("""
            import sys, json
            sys.stdin.readline()
            print(json.dumps({"id": json.loads(sys.stdin.readline())["id"], "result": {"serviceVersion": "0.2.0"}}), flush=True)
            sys.stdin.read()
        """, key=KEY)
        self.assertIn("cannot encrypt", self.raises(p.start, reason="no encryption").message)

    def test_close(self):
        p = self.fake(["ok"])
        p.start()
        pid = p.pid()
        results = []
        waiting = threading.Thread(target=lambda: results.append(self.raises(lambda: p.call("no answer"))))
        waiting.start()
        time.sleep(0.2)
        start = time.monotonic()
        p.close()  # the fake ignores `shutdown`, so it is killed
        self.assertLess(time.monotonic() - start, 5)
        waiting.join(2)
        self.assertEqual(len(results), 1)
        self.assertFalse(alive(pid))
        p.close()
        self.raises(lambda: p.call("ping"), reason="closed")
        self.raises(p.start, reason="closed")

    def test_close_while_it_restarts_or_starts(self):
        p = self.fake(["ok", "silent"], request_timeout=20)
        p.start()
        self.raises(lambda: p.call("boom"))
        results = []
        waiting = threading.Thread(target=lambda: results.append(self.raises(lambda: p.call("ping"), reason="closed")))
        waiting.start()
        wait_until(lambda: p.pid() is not None)
        p.close()
        waiting.join(3)
        self.assertEqual(len(results), 1)
        p = self.fake(["silent"], request_timeout=20)
        starting = threading.Thread(target=lambda: results.append(self.raises(p.start)))
        starting.start()
        wait_until(lambda: p.pid() is not None)
        p.close()
        starting.join(3)
        self.assertEqual(len(results), 2)

    def test_unsendable_requests(self):
        p = self.fake(["ok"])
        p.start()
        self.raises(lambda: p.call("ping", {"body": "x" * 1_048_576}), code=1008)
        for bad in (float("nan"), set(), {1, 2}, object()):
            self.raises(lambda: p.call("ping", {"x": bad}), code=-32602)
        loop = []
        loop.append(loop)
        self.raises(lambda: p.call("ping", {"x": loop}), code=-32602)
        self.assertEqual(p.call("ping", {"x": "half \ud83d"}), {"run": 0})

    def test_key_shapes(self):
        self.assertIsNone(key_hex(None))
        for key in (KEY, KEY.upper(), bytes.fromhex(KEY), bytearray.fromhex(KEY), memoryview(bytes.fromhex(KEY))):
            self.assertEqual(key_hex(key), KEY)
        for key in ("", b"", "ab" * 31, b"x" * 31, KEY + "\n", 7, "zz" * 32):
            error = self.raises(lambda: VaultProcess(command="nothing", vault_path="x", app_id="a", key=key), code=-32602)
            if key and len(str(key)) > 3:
                self.assertNotIn(str(key), error.message)

    def test_a_restart_that_cannot_get_a_thread_ends_as_down(self):
        p = self.fake(["ok"], request_timeout=5)
        p.start()

        def no_thread():
            raise RuntimeError("can't start new thread")

        p._spawn = no_thread
        self.raises(lambda: p.call("boom"), reason="service exited")
        start = time.monotonic()
        self.raises(lambda: p.call("ping"), reason="service down")
        self.assertLess(time.monotonic() - start, 2)


class Repairs(Base):
    def test_a_call_waits_through_a_repair(self):
        heard = []

        def on_repair(state):
            heard.append(state)
            raise RuntimeError("the app has a bug")

        p = self.fake(["ok"], request_timeout=0.7, on_repair=on_repair)
        p.start()
        other = []
        aside = threading.Thread(target=lambda: wait_until(lambda: heard) and other.append(p.call("ping")))
        aside.start()
        self.assertEqual(p.call("repair", {"ms": 1500}), {"run": 0})
        aside.join()
        self.assertEqual(other, [{"run": 0}])
        self.assertTrue(wait_until(lambda: heard == ["started", "finished"]))
        self.raises(lambda: p.call("repair", {"ms": 1, "mute": True}), reason="timeout")

    def test_the_first_hello_waits_and_so_do_calls_made_meanwhile(self):
        p = self.fake(["ok", "repairs"], request_timeout=1.0)
        p.start()
        self.raises(lambda: p.call("boom"), reason="service exited")
        self.assertEqual(p.call("ping"), {"run": 1})
        self.fake(["repairs"], request_timeout=1.0).start()

    def test_a_service_that_ends_during_a_repair_fails_its_calls_at_once(self):
        heard = []
        p = self.fake(["ok"], on_repair=heard.append)
        p.start()
        self.raises(lambda: p.call("repair", {"ms": 100, "die": True}), reason="service exited")
        self.assertTrue(wait_until(lambda: heard == ["started", "finished"]))
        self.assertEqual(p.call("ping"), {"run": 1})

    def test_a_repair_that_never_ends_stops_the_clock_for_a_while_only(self):
        with mock.patch("hypersynapse_client.process._REPAIR_MOST", 1.0):
            p = self.fake(["ok"], request_timeout=0.5)
            p.start()
            start = time.monotonic()
            self.raises(lambda: p.call("repair", {"ms": 60_000}), reason="timeout")
            self.assertGreater(time.monotonic() - start, 1.4)

    def test_closing_during_a_repair_loses_nothing(self):
        path = fresh_dir("repair") / "vault.db"
        p = self.real(path=path)
        for i in range(200):
            p.call("memory.write", {"kind": "knowledge", "title": f"note {i}", "body": "b " * 400, "origin": "user", "trust": "trusted"})
        p.close()
        with open(path, "r+b") as file:
            file.write(bytes(4096))
        started = threading.Event()
        p = self.make(**SERVICE, vault_path=path, on_repair=lambda _: started.set())
        opening = threading.Thread(target=lambda: self._try(p.start))
        opening.start()
        self.assertTrue(started.wait(20))
        p.close()
        opening.join()
        p = self.real(path=path)
        self.assertEqual(len({m["title"] for m in p.call("memory.list", {"limit": 500})["items"]}), 200)

    @staticmethod
    def _try(call):
        try:
            call()
        except VaultError:
            pass
