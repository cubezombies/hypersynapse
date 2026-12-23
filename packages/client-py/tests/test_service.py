import json
import os
import signal
import subprocess
import sys
import textwrap
import threading
import time
import unittest

from hypersynapse_client import VaultError

from .helpers import ROOT, SERVICE, fresh_dir, wait_until
from .test_process import KEY, alive
from .test_process import Base as _Base


def kill(pid: int) -> None:
    os.kill(pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)


class RealService(_Base):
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
            from hypersynapse_client import VaultProcess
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
