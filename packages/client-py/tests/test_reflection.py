import asyncio
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from hypersynapse_client import AsyncVault, VaultError, create_vault
from hypersynapse_client.reflection import run_reflection

from .helpers import SERVICE, fresh_dir, wait_until

MINUTE = 0.03  # one minute of reflection's time, in these tests
NOTHING = '{"type":"nothing"}'
LESSON = '{"type":"lesson","title":"Clear the cache","body":"b","sources":["a","b"],"reason":"r"}'


class Fake:
    """A vault that hands out `tasks` tasks and then says `reason`. Writes down every call."""

    def __init__(self, tasks=1, reason="nothing", **settings):
        self.calls, self.left, self.reason, self.running, self.count = [], tasks, reason, False, 0
        self.values = {"reflection.enabled": True, "reflection.idleMinutes": 5, **settings}
        self.stored = lambda answer: answer["type"]
        self.expires = 900
        self.model = SimpleNamespace(settings=self.settings, next_reflection=self.next, answer_reflection=self.answer, release_reflection=self.release)
        self.user = SimpleNamespace(reflection_status=lambda: {"running": self.running, "sessionId": "s"})

    def settings(self):
        return {"items": [{"key": k, "value": v} for k, v in self.values.items()]}

    def next(self, **p):
        self.calls.append(f"next {p.get('sessionId', '-')}")
        if self.left <= 0:
            return {"task": None, "sessionId": None, "reason": self.reason}
        self.left -= 1
        self.count += 1
        self.running = True
        until = datetime.now(timezone.utc) + timedelta(seconds=self.expires)
        return {"sessionId": "s", "task": {"id": f"t{self.count}", "sessionId": "s", "question": "q?", "accepts": ["nothing"], "memories": [],
                                           "expiresAt": until.isoformat(timespec="milliseconds").replace("+00:00", "Z")}}

    def answer(self, **p):
        self.running = False
        self.calls.append(f"answer {p['answer']['type']}" + (" +vector" if p.get("embedding") else ""))
        return {"stored": self.stored(p["answer"])}

    def release(self, **p):
        self.running = False
        self.calls.append(f"release {p['why']}")
        return {"ok": True}


class Reflecting(unittest.TestCase):
    def start(self, fake, ask=lambda prompt, cancelled: NOTHING, **options):
        r = run_reflection(fake.model, fake.user, ask=ask, _minute=MINUTE, **options)
        self.addCleanup(r.stop)
        return r

    def settle(self, minutes=30):
        time.sleep(minutes * MINUTE)

    def test_works_until_nothing_is_left_then_waits_for_the_user(self):
        f, prompts = Fake(2), []
        r = self.start(f, lambda prompt, cancelled: prompts.append(prompt) or NOTHING)
        done = ["next -", "answer nothing", "next s", "answer nothing", "next s"]
        self.assertTrue(wait_until(lambda: len(f.calls) >= 5))
        self.settle()
        self.assertEqual(f.calls, done)
        self.assertIn("q?", prompts[0])
        r.active()
        self.assertTrue(wait_until(lambda: len(f.calls) == 6))

    def test_never_without_idleness_nor_when_off(self):
        f = Fake(5)
        r = self.start(f)
        for _ in range(60):
            r.active()
            time.sleep(MINUTE / 2)
        self.assertEqual(f.calls, [])
        f = Fake(5, **{"reflection.enabled": False})
        self.start(f)
        self.settle()
        self.assertEqual(f.calls, [])
        f.values["reflection.enabled"] = True
        self.assertTrue(wait_until(lambda: f.calls))

    def test_active_stops_the_model_and_gives_the_task_back(self):
        f, seen = Fake(1), []

        def ask(prompt, cancelled):
            seen.append(cancelled)
            time.sleep(0.5)  # an app that does not listen
            return LESSON

        r = self.start(f, ask)
        self.assertTrue(wait_until(lambda: seen))
        r.active()
        self.assertTrue(seen[0].is_set())
        self.assertTrue(wait_until(lambda: "release user_active" in f.calls, 0.3))
        time.sleep(0.6)
        self.assertNotIn("answer lesson", f.calls)

    def test_active_while_a_task_is_on_its_way(self):
        f = Fake(1)
        real, asked = f.next, threading.Event()

        def slow(**p):
            asked.set()
            time.sleep(0.2)
            return real(**p)

        f.model.next_reflection = slow
        models = []
        r = self.start(f, lambda p, c: models.append(1) or NOTHING)
        self.assertTrue(asked.wait(5))
        r.active()
        self.assertTrue(wait_until(lambda: "release user_active" in f.calls))
        self.assertEqual(models, [])

    def test_busy_and_may_run_are_tried_again(self):
        f = Fake(0, "busy")
        self.start(f)
        self.assertTrue(wait_until(lambda: len(f.calls) >= 3))
        f, answers = Fake(1), iter([False, None, RuntimeError, True])

        def may_run():
            a = next(answers, True)
            if a is RuntimeError:
                raise a
            return a

        self.start(f, may_run=may_run)
        self.assertTrue(wait_until(lambda: len(f.calls) == 3))
        self.assertIsNone(next(answers, None))

    def test_a_failing_model_ends_the_session(self):
        def broken(prompt, cancelled):
            raise RuntimeError("out of memory")

        f = Fake(5)
        self.start(f, broken)
        self.assertTrue(wait_until(lambda: "release model_error" in f.calls))
        self.settle()
        self.assertEqual(f.calls, ["next -", "release model_error"])

    def test_a_model_that_never_answers_is_given_up_in_time(self):
        f, over = Fake(1), threading.Event()
        f.expires = 10.3  # less the margin of 10 seconds
        self.start(f, lambda prompt, cancelled: over.wait(20) or cancelled.is_set() and NOTHING)
        self.assertTrue(wait_until(lambda: "release model_error" in f.calls, 3))
        over.set()

    def test_unusable_replies(self):
        f = Fake(9)
        self.start(f, lambda p, c: "no idea")
        self.assertTrue(wait_until(lambda: f.calls.count("release unusable") == 3))
        self.settle()
        self.assertEqual(len(f.calls), 6)
        f = Fake(9)
        f.stored = lambda a: "refused"
        self.start(f)
        self.settle(60)
        self.assertEqual(f.calls.count("answer nothing"), 3)

    def test_embed(self):
        for embed, expected in ((lambda t: {"modelId": "m", "vector": (1, 2.5)}, "answer lesson +vector"), (lambda t: 1 / 0, "answer lesson"),
                                (lambda t: {"modelId": "m", "vector": [float("nan")]}, "answer lesson")):
            f = Fake(1)
            self.start(f, lambda p, c: LESSON, embed=embed)
            self.assertTrue(wait_until(lambda: len(f.calls) >= 2))
            self.assertEqual(f.calls[1], expected)

    def test_stop_in_the_window(self):
        f, seen = Fake(1), []
        self.start(f, lambda p, cancelled: seen.append(1) or (cancelled.wait(20) and NOTHING), _watch=0.05)
        self.assertTrue(wait_until(lambda: seen))
        f.running = False
        self.settle(20)
        self.assertEqual(f.calls, ["next -"])

    def test_a_failing_and_an_old_service(self):
        for code, tries in ((-32603, 2), (-32601, 1)):
            f, asked = Fake(1), []

            def fail(**p):
                asked.append(1)
                raise VaultError(code, "no")

            f.model.next_reflection = fail
            r = self.start(f)
            self.assertTrue(wait_until(lambda: asked))
            self.settle(20)
            self.assertEqual(len(asked), 1)
            r.active()
            self.settle(20)
            self.assertEqual(len(asked), tries)

    def test_after_the_computer_slept_the_idle_time_starts_over(self):
        f, ahead = Fake(1), [0.0]
        self.start(f, _now=lambda: time.time() + ahead[0])
        time.sleep(3 * MINUTE)
        for _ in range(8):  # asleep again and again, never idle for long enough between
            ahead[0] += 3600
            time.sleep(2.5 * MINUTE)
        self.assertEqual(f.calls, [])
        self.assertTrue(wait_until(lambda: f.calls))

    def test_stop_ends_everything_quickly(self):
        f, seen = Fake(5), []
        r = self.start(f, lambda p, c: seen.append(c) or time.sleep(3) or NOTHING)
        self.assertTrue(wait_until(lambda: seen))
        start = time.monotonic()
        r.stop()
        self.assertLess(time.monotonic() - start, 1.5)
        self.assertTrue(seen[0].is_set())
        self.assertEqual(f.calls, ["next -", "release closing"])
        r.stop()
        r.active()
        self.settle()
        self.assertEqual(len(f.calls), 2)

    def test_a_second_stop_waits_for_the_first(self):
        f, seen = Fake(1), []
        release = f.release
        f.model.release_reflection = lambda **p: (time.sleep(0.4), release(**p))
        r = self.start(f, lambda p, c: seen.append(c) or c.wait(5) and NOTHING)
        self.assertTrue(wait_until(lambda: seen))
        first = threading.Thread(target=r.stop)
        first.start()
        time.sleep(0.1)
        r.stop()
        self.assertIn("release closing", f.calls)
        first.join()


def fail_twice(write):
    return [write(situation="Send the report by mail", approach=a, outcome="failure") for a in ("Tried the big file", "Tried again")]


class RealService(unittest.TestCase):
    def test_two_failures_become_a_lesson(self):
        with create_vault(**SERVICE, vault_path=fresh_dir("reflect") / "vault.db", app_id="test") as vault:
            fail_twice(vault.model_api.record_experience)
            ids = [m["id"] for m in vault.model_api.list()["items"]]
            answer = '{"type":"lesson","title":"Share a link","body":"Large files bounce.","sources":["%s","%s"],"reason":"both"}' % tuple(ids[:2])
            r = vault._start_reflection(ask=lambda prompt, cancelled: answer, _minute=0.01)
            with self.assertRaisesRegex(RuntimeError, "already"):
                vault.start_reflection(ask=lambda p, c: "")
            self.assertTrue(wait_until(lambda: any(m["title"] == "Share a link" for m in vault.user_api.list(kinds=["lesson"])["items"])))
            r.stop()
            vault.start_reflection(ask=lambda p, c: "")

    def test_with_asyncio(self):
        async def main():
            async with AsyncVault.open(**SERVICE, vault_path=fresh_dir("reflect-aio") / "vault.db", app_id="test") as vault:
                await vault.model_api.record_experience(situation="Send the report", approach="a", outcome="failure")
                await vault.model_api.record_experience(situation="Send the report", approach="b", outcome="failure")
                began, ended = asyncio.Event(), asyncio.Event()

                async def ask(prompt):
                    began.set()
                    try:
                        await asyncio.sleep(30)
                    finally:
                        ended.set()

                r = vault._start_reflection(ask=ask, may_run=lambda: True, _minute=0.01)
                await asyncio.wait_for(began.wait(), 10)
                r.active()
                await asyncio.wait_for(ended.wait(), 2)
                await r.stop()

        asyncio.run(main())

    def test_with_asyncio_embed_is_cancelled_too(self):
        async def main():
            async with AsyncVault.open(**SERVICE, vault_path=fresh_dir("reflect-embed") / "vault.db", app_id="test") as vault:
                await vault.model_api.record_experience(situation="Send the report", approach="a", outcome="failure")
                await vault.model_api.record_experience(situation="Send the report", approach="b", outcome="failure")
                began, ended = asyncio.Event(), asyncio.Event()

                async def embed(text):
                    began.set()
                    try:
                        await asyncio.sleep(30)
                    finally:
                        ended.set()

                r = vault._start_reflection(ask=lambda prompt: LESSON, embed=embed, _minute=0.01)
                await asyncio.wait_for(began.wait(), 10)
                r.active()
                await asyncio.wait_for(ended.wait(), 2)
                await r.stop()

        asyncio.run(main())
