import json
import os
import signal
import subprocess
import sys
import textwrap
import threading
import time
import unittest

from engram_client import VaultError, VaultProcess
from engram_client.process import key_hex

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


def kill(pid: int) -> None:
    os.kill(pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)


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
        p = self.script("""print('{"fatal":{"code":1010,"message":"not a vault"}}', flush=True)""")
        self.assertEqual(self.raises(p.start, code=1010).message, "not a vault")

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


class RealService(Base):
    def test_calls_and_errors(self):
        path = fresh_dir("calls") / "vault.db"
        p = self.real(path=path)
        self.assertEqual(p.info["appId"], "test")
        self.raises(lambda: p.call("memory.get", {"id": "01ARZ3NDEKTSV4RRFFQ69G5FAV"}), code=1003)
        other = self.make(**SERVICE, vault_path=path)
        self.raises(other.start, code=1004)

    def test_threads_get_their_own_answers(self):
        p = self.real("threads")
        wrong = []

        def work(n):
            for i in range(25):
                title = f"note {n}-{i}"
                item = p.call("memory.write", {"kind": "knowledge", "title": title, "body": "x", "origin": "user", "trust": "trusted"})
                got = p.call("memory.get", {"id": item["memory"]["id"] if "memory" in item else item["id"]})
                if title not in json.dumps(got):
                    wrong.append((title, got))

        threads = [threading.Thread(target=work, args=(n,)) for n in range(16)]
        [t.start() for t in threads]
        [t.join(60) for t in threads]
        self.assertFalse(any(t.is_alive() for t in threads))
        self.assertEqual(wrong, [])
        self.assertEqual(p.call("memory.list", {"limit": 1})["items"][0]["title"][:5], "note ")

    def test_a_crash_under_load_hangs_nobody(self):
        p = self.real("load")
        end = time.monotonic() + 4
        slowest = []

        def work():
            while time.monotonic() < end:
                start = time.monotonic()
                try:
                    p.call("memory.list", {})
                except VaultError:
                    pass
                slowest.append(time.monotonic() - start)

        threads = [threading.Thread(target=work) for _ in range(8)]
        [t.start() for t in threads]
        time.sleep(0.5)
        old = p.pid()
        kill(old)
        [t.join(20) for t in threads]
        self.assertFalse(any(t.is_alive() for t in threads))
        self.assertLess(max(slowest), 10)
        p.call("memory.list", {})
        self.assertNotEqual(p.pid(), old)

    def test_defaults_return_after_a_restart(self):
        p = self.real("defaults", defaults={"recall.limit": 7})
        value = lambda: next(i for i in p.call("settings.get")["items"] if i["key"] == "recall.limit")
        self.assertEqual((value()["value"], value()["source"]), (7, "host"))
        old = p.pid()
        kill(old)
        self.assertTrue(wait_until(lambda: p.pid() != old))
        self.assertEqual(value()["value"], 7)

    def test_log_callback_may_fail_or_call_back(self):
        lines = []

        def bad(line):
            lines.append(line)
            raise RuntimeError("no")

        p = self.real("log", on_log=bad, defaults={"no.such": 1})
        self.assertTrue(wait_until(lambda: lines))
        p.call("memory.list")

        asked = []
        box = {}
        box["p"] = self.make(**SERVICE, vault_path=fresh_dir("log2") / "vault.db", defaults={"no.such": 1},
                             on_log=lambda line: asked.append(box["p"].call("recall", {"query": "x"})))
        box["p"].start()
        self.assertTrue(wait_until(lambda: asked))

    def test_key(self):
        path, logs = fresh_dir("key") / "vault.db", []
        p = self.real(path=path, key=bytes.fromhex(KEY), on_log=logs.append)
        self.assertTrue(p.info["encrypted"])
        if os.name == "nt":
            shown = subprocess.run(["powershell", "-NoProfile", "-Command", f"(Get-CimInstance Win32_Process -Filter 'ProcessId={p.pid()}').CommandLine"],
                                   capture_output=True, text=True).stdout
            self.assertIn("--key-stdin", shown)
            self.assertNotIn(KEY, shown)
        old = p.pid()
        kill(old)
        self.assertTrue(wait_until(lambda: p.pid() != old))
        p.call("memory.list")
        text = repr(p) + repr(vars(p)) + "".join(repr(v) + repr(getattr(v, "__dict__", "")) for v in vars(p).values())
        p.close()
        errors = [self.raises(self.make(**SERVICE, vault_path=path, key=k).start, code=c) for k, c in ((None, 1011), ("cd" * 32, 1012))]
        self.assertNotIn(KEY, (text + repr(logs) + "".join(e.message + repr(e.data) for e in errors)).lower())
        self.assertNotIn(repr(bytes.fromhex(KEY))[2:-1], text)

    def test_no_service_survives_the_app(self):
        code = """
            import sys, json, time
            sys.path.insert(0, sys.argv[1])
            from engram_client import VaultProcess
            s = json.loads(sys.argv[2])
            p = VaultProcess(**s, app_id="test")
            p.start()
            print(p.pid(), flush=True)
            if sys.argv[3] == "stay": time.sleep(60)
        """
        file = fresh_dir("app") / "app.py"
        file.write_text(textwrap.dedent(code))
        for how in ("stay", "return"):
            with self.subTest(how):
                vault = str(file.with_name(f"{how}.db"))
                app = subprocess.Popen([sys.executable, str(file), str(ROOT / "packages/client-py"), json.dumps({**SERVICE, "vault_path": vault}), how],
                                       stdout=subprocess.PIPE, text=True)
                pid = int(app.stdout.readline())
                if how == "stay":
                    app.kill()
                app.wait(15)
                app.stdout.close()
                self.assertTrue(wait_until(lambda: not alive(pid), 5))
                self.real(path=vault).call("memory.list")
