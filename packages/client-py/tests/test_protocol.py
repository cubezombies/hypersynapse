import ast
import json
import re
import sys
import unittest
from pathlib import Path

import hypersynapse_client as hypersynapse

from .helpers import ROOT

PACKAGE = Path(hypersynapse.__file__).parent
TOML = (PACKAGE.parent / "pyproject.toml").read_text("utf-8")


class Protocol(unittest.TestCase):
    def test_constants_match_the_protocol(self):
        doc = json.loads((ROOT / "packages/protocol/schema/protocol.json").read_text("utf-8"))
        self.assertEqual(dict(hypersynapse.ERROR_CODES), doc["errors"])
        self.assertEqual(hypersynapse.PROTOCOL_VERSION, doc["protocolVersion"])
        self.assertEqual(hypersynapse.LINE_MAX_BYTES, doc["limits"]["lineMaxBytes"])

    def test_version(self):
        version = json.loads((ROOT / "package.json").read_text("utf-8"))["version"]
        self.assertEqual(hypersynapse.__version__, version)
        self.assertIn(f'version = "{version}"', TOML)

    def test_no_dependencies(self):
        self.assertRegex(TOML, re.compile(r"^dependencies = \[\]$", re.M))
        for file in PACKAGE.glob("*.py"):
            for node in ast.walk(ast.parse(file.read_text("utf-8"))):
                names = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module] if isinstance(node, ast.ImportFrom) and not node.level else []
                for name in names:
                    self.assertIn(name.split(".")[0], sys.stdlib_module_names, file.name)

    def test_error(self):
        error = hypersynapse.VaultError(1003, "not found", {"id": "x"})
        self.assertEqual((error.code, error.message, error.data, str(error)), (1003, "not found", {"id": "x"}, "not found"))
