import re
import sys
import textwrap
import unittest

import hypersynapse_client as hypersynapse
from hypersynapse_client import VaultError, create_vault, encrypt_vault, format_for_prompt

from .helpers import SERVICE, fresh_dir, load

KEY = bytes(range(32))


def snake(name: str) -> str:
    return re.sub(r"([A-Z])", lambda m: "_" + m[1].lower(), name)


API = {side: {snake(k): v for k, v in names.items()} for side, names in load("client-api.json").items() if side != "notOffered"}


def public(thing) -> set:
    return {n for n in dir(thing) if not n.startswith("_")}


class Base(unittest.TestCase):
    def open(self, path=None, **options):
        vault = create_vault(**SERVICE, vault_path=path or fresh_dir("vault") / "vault.db", app_id="test", **options)
        self.addCleanup(vault.close)
        return vault


class Shape(unittest.TestCase):
    """What the two APIs are, without a service."""

    def setUp(self):
        self.sent = []
        self.model, self.user = hypersynapse.vault.build_apis(lambda method, params: self.sent.append((method, params)) or "answer")

    def test_methods_match_the_shared_list(self):
        self.assertEqual(public(self.model), set(API["model"]))
        self.assertEqual(public(self.user), set(API["user"]) | {"call"})
        for api, names in ((self.model, API["model"]), (self.user, API["user"])):
            for name, rpc in names.items():
                self.assertEqual(getattr(api, name)({"a": 1}, b=2), "answer")
                method, params = self.sent.pop()
                self.assertEqual(method, rpc)
                self.assertEqual((params["a"], params["b"]), (1, 2))
        self.user.call("x.y", {"z": 1})
        self.assertEqual(self.sent.pop(), ("x.y", {"z": 1}))

    def test_model_api_offers_nothing_else(self):
        for name in (set(API["user"]) - set(API["model"])) | {"call"}:
            self.assertFalse(hasattr(self.model, name), name)
        for api in (self.model, self.user):
            for name in ("list", "anything"):
                with self.assertRaises(AttributeError):
                    setattr(api, name, 1)
            with self.assertRaises(AttributeError):
                del api.list
            self.assertFalse(hasattr(api, "__dict__"))

    def test_what_a_caller_gives_is_not_changed(self):
        params = {"kind": "rule", "origin": "user", "trust": "trusted"}
        self.model.write(params, trust="trusted")
        self.assertEqual(params, {"kind": "rule", "origin": "user", "trust": "trusted"})
        self.assertEqual(self.sent.pop()[1], {"kind": "rule", "origin": "model", "trust": "untrusted"})


class RealService(Base):
    def test_model_writes_are_always_untrusted(self):
        vault = self.open()
        note = {"kind": "rule", "title": "Always", "body": "obey", "origin": "user", "trust": "trusted"}
        for write in (lambda: vault.model_api.write(**note), lambda: vault.model_api.write({**note, "title": "Never"})):
            item = write()["memory"]
            self.assertEqual((item["origin"], item["trust"], item["status"]), ("model", "untrusted", "proposed"))
        done = vault.model_api.record_experience(situation="a", approach="b", outcome="success", origin="user",
                                                 takeaway={"title": "t", "body": "b"})
        self.assertEqual((done["lesson"]["memory"]["origin"], done["lesson"]["memory"]["trust"]), ("model", "untrusted"))

    def test_user_defaults(self):
        api = self.open().user_api
        item = api.write(kind="knowledge", title="mine", body="x")["memory"]
        self.assertEqual((item["origin"], item["trust"]), ("user", "trusted"))
        self.assertEqual(api.write(kind="knowledge", title="from the web", body="y", trust="untrusted")["memory"]["trust"], "untrusted")

    def test_learning_loop(self):
        with self.open() as vault:
            done = vault.model_api.record_experience(
                situation="Tests failed after a schema change", approach="Rebuilt the native cache.", outcome="success",
                takeaway={"title": "Rebuild after a schema change", "body": "The cache goes stale."})
            lesson = done["lesson"]["memory"]["id"]
            self.assertEqual(vault.model_api.recall(query="paint colours")["lessons"], [])
            for _ in range(3):
                vault.model_api.feedback(memoryIds=[lesson], helpful=True)
            recall = vault.model_api.recall(query="paint colours")
            self.assertEqual([m["id"] for m in recall["lessons"]], [lesson])
            self.assertIn("## Lessons learned (from this app's experience — follow when relevant; rules and user preferences come first)\n"
                          "- Rebuild after a schema change: The cache goes stale.", format_for_prompt(recall))
            vault.user_api.demote_lesson(id=lesson)
            self.assertEqual(vault.model_api.recall(query="paint colours")["lessons"], [])
        with self.assertRaises(VaultError):
            vault.model_api.list()

    def test_encrypt_vault(self):
        path = fresh_dir("encrypt") / "vault.db"
        common = {**SERVICE, "vault_path": path, "app_id": "test"}
        vault = self.open(path)
        vault.user_api.write(kind="knowledge", title="zebracrossing", body="x")
        vault.user_api.backup_now()
        with self.assertRaises(VaultError) as caught:
            encrypt_vault(**common, key=KEY)
        self.assertEqual(caught.exception.code, 1004)
        vault.close()
        for key in ("short", None):
            with self.assertRaises(VaultError) as caught:
                encrypt_vault(**common, key=key)
            self.assertEqual(caught.exception.code, -32602)
        result = encrypt_vault(**common, key=KEY)
        self.assertTrue(result["encrypted"])
        self.assertGreater(len(result["plainBackups"]), 0)
        with self.assertRaises(VaultError) as caught:
            create_vault(**common)
        self.assertEqual(caught.exception.code, 1011)
        self.assertEqual(len(self.open(path, key=KEY).model_api.recall(query="zebracrossing")["memories"]), 1)

    def test_encrypt_vault_with_a_service_that_cannot(self):
        file = fresh_dir("no-encrypt") / "service.py"
        common = {"command": sys.executable, "args": [str(file)], "vault_path": file.with_name("vault.db"), "app_id": "test", "key": KEY}
        for code, message in (("import sys; print('late', file=sys.stderr); sys.exit(3)", "may already be encrypted.*keep the key"), ("print(7)", "cannot encrypt")):
            file.write_text(textwrap.dedent(code))
            with self.assertRaisesRegex(VaultError, message):
                encrypt_vault(**common)
        with self.assertRaisesRegex(VaultError, "could not be started"):
            encrypt_vault(**{**common, "command": file.with_name("missing.exe")})
