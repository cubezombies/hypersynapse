import time
import unittest

from hypersynapse_client import format_for_prompt, read_answer, reflection_prompt

from .helpers import load


class SharedExamples(unittest.TestCase):
    """The same examples the TypeScript client is tested against."""

    maxDiff = None

    @classmethod
    def setUpClass(cls):
        cls.cases = load("prompt-cases.json")

    def test_shared_examples(self):
        self.assertGreaterEqual(len(self.cases["recall"]), 40)
        for case in self.cases["recall"]:
            with self.subTest(case["name"]):
                self.assertEqual(format_for_prompt(case["recall"]), case["expected"])

    def test_reflection_prompt(self):
        for case in self.cases["reflection"]:
            with self.subTest(case["name"]):
                self.assertEqual(reflection_prompt(case["task"]), case["expected"])

    def test_answers(self):
        for case in self.cases["answers"]:
            with self.subTest(case["name"]):
                self.assertEqual(read_answer(case["reply"]), case["expected"])

    def test_hostile_replies_are_read_quickly(self):
        for reply in ("{" * 1_000_000, '{"' * 500_000, '{"a":' * 200_000, "x{" * 500_000, '{"a":[' * 10_000 + "]}" * 10_000):
            start = time.perf_counter()
            read_answer(reply + '{"type":"nothing"}')
            self.assertLess(time.perf_counter() - start, 1.0)
        self.assertEqual(read_answer("x{" * 500_000 + '}{"type":"nothing"}'), {"type": "nothing"})
        self.assertIsNone(read_answer(None))

    def test_a_number_too_large_is_not_an_answer(self):
        self.assertIsNone(read_answer('{"type":"nothing","n":1e999}'))
        self.assertEqual(read_answer('{"type":"nothing","n":1.5}'), {"type": "nothing", "n": 1.5})
