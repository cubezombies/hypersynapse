"""The protocol's fixed values. The tests compare them with packages/protocol/schema/protocol.json."""
from __future__ import annotations

from types import MappingProxyType
from typing import Any, Mapping

PROTOCOL_VERSION = "1.5.0"
LINE_MAX_BYTES = 1048576
ERROR_CODES: Mapping[str, int] = MappingProxyType({
    "PARSE_ERROR": -32700,
    "INVALID_REQUEST": -32600,
    "METHOD_NOT_FOUND": -32601,
    "INVALID_PARAMS": -32602,
    "INTERNAL": -32603,
    "SECRET_DETECTED": 1001,
    "UNTRUSTED_RULE": 1002,
    "NOT_FOUND": 1003,
    "VAULT_IN_USE": 1004,
    "VAULT_READ_ONLY": 1005,
    "PROTOCOL_MISMATCH": 1006,
    "IMPORT_INVALID": 1007,
    "REQUEST_TOO_LARGE": 1008,
    "NOT_ALLOWED": 1009,
    "NOT_A_VAULT": 1010,
    "KEY_REQUIRED": 1011,
    "KEY_WRONG": 1012,
    "NOT_ENCRYPTED": 1013,
})


class VaultError(Exception):
    """What the vault, or the way to it, could not do. `code` is one of ERROR_CODES."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data

    def __reduce__(self):
        return type(self), (self.code, self.message, self.data)
