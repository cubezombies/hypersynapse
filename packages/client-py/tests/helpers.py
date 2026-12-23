"""What the tests share: where things are, and how to run the service from its source."""
import json
import os
import shutil
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "packages" / "protocol" / "fixtures"
SERVICE = {
    "command": shutil.which("node") or "node",
    "args": ["--import", "tsx", str(ROOT / "packages" / "service" / "src" / "main.ts")],
    "cwd": str(ROOT),
}


def load(name: str):
    return json.loads((FIXTURES / name).read_text("utf-8"))


def fresh_dir(name: str) -> Path:
    path = ROOT / "tmp" / f"py-{name}-{os.getpid()}-{time.time_ns() // 1_000_000}-{uuid.uuid4().hex[:8]}"  # the form that `npm test` clears away
    path.mkdir(parents=True)
    return path


def wait_until(check, seconds: float = 10.0) -> bool:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return True
        time.sleep(0.02)
    return bool(check())
