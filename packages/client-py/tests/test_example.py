import os
import subprocess
import sys
import unittest

from .helpers import ROOT, fresh_dir

SERVICE = ROOT / "packages/service/dist" / ("hypersynapse-service.exe" if os.name == "nt" else "hypersynapse-service")
SECRET = "correct horse"


@unittest.skipUnless(SERVICE.exists(), "needs the built service: npm run build:service")
class Notes(unittest.TestCase):
    def setUp(self):
        self.data = fresh_dir("notes") / "data"

    def notes(self, *args, password=SECRET):
        done = subprocess.run([sys.executable, str(ROOT / "examples/python-notes/notes.py"), "--data", str(self.data), *args], cwd=self.data.parent,
                              env={**os.environ, "NOTES_PASSWORD": password, "PYTHONIOENCODING": "utf-8"}, capture_output=True, text=True, encoding="utf-8")
        self.assertNotIn("Traceback", done.stderr)
        return done

    def test_notes(self):
        self.assertEqual(self.notes("add", "The boiler code is 4711 blue").returncode, 0)
        answer = self.notes("ask", "boiler").stdout
        self.assertIn("The boiler code is 4711 blue", answer.split("## Reference memories")[1])
        self.assertIn("## Lessons learned", self.notes("learn").stdout)
        files = [f for f in self.data.rglob("*") if f.is_file()]
        self.assertGreaterEqual(len(files), 2)
        for file in files:
            content = file.read_bytes()
            self.assertNotIn(b"boiler", content, file)
            self.assertNotIn(SECRET.encode(), content, file)

    def test_wrong_password(self):
        self.notes("add", "The boiler code is 4711 blue")
        wrong = self.notes("ask", "boiler", password="wrong")
        self.assertEqual((wrong.returncode, wrong.stderr.strip(), wrong.stdout), (1, "Wrong password.", ""))
        self.assertIn("4711", self.notes("ask", "boiler").stdout)

    def test_missing_service(self):
        done = self.notes("--service", str(self.data / "nothing.exe"), "ask", "x")
        self.assertEqual(done.returncode, 1)
        self.assertIn("could not be started", done.stderr)
