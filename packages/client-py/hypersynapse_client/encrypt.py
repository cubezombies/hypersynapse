"""Encrypts a vault that exists already."""
from __future__ import annotations

import json
import os
import subprocess
from typing import Any, Callable, Sequence

from .errors import ERROR_CODES, VaultError
from .process import _HIDDEN, Key, _internal, key_hex


def encrypt_vault(*, command: str | os.PathLike, args: Sequence[str] = (), vault_path: str | os.PathLike, app_id: str, key: Key,
                  remove_plain_backups: bool = False, on_log: Callable[[str], None] | None = None,
                  cwd: str | os.PathLike | None = None) -> dict[str, Any]:
    """Encrypt an existing vault. It must be closed. A lost key cannot be recovered.

    Returns `plainBackups`, the older copies that anyone can still read, and `removed`, those just deleted. Ask the user
    before using `remove_plain_backups`. The service encrypts and checks a copy and replaces the vault with it last, so a
    failure it reports leaves the vault as it was. If it stops without an answer, keep the key and call this again.
    """
    secret = key_hex(key)
    if secret is None:
        raise VaultError(ERROR_CODES["INVALID_PARAMS"], "encrypt_vault needs a key")
    line = [os.fspath(command), *args, "--vault", os.path.abspath(os.fspath(vault_path)), "--app", app_id, "--encrypt", "--key-stdin",
            *(["--remove-plain-backups"] if remove_plain_backups else [])]
    try:
        process = subprocess.Popen(line, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, creationflags=_HIDDEN)
    except (OSError, ValueError) as error:
        raise _internal(f"the service could not be started: {error}", "spawn failed") from None
    with process:
        out, log = process.communicate(json.dumps({"key": secret}).encode() + b"\n")
    for text in log.decode("utf-8", "replace").splitlines() if on_log else ():
        try:
            on_log(text)
        except Exception:  # the app's own trouble: the result matters more
            pass
    for text in out.split(b"\n"):
        try:
            message = json.loads(text)
        except ValueError:
            continue
        if not isinstance(message, dict):
            continue
        if isinstance(fatal := message.get("fatal"), dict):
            raise VaultError(fatal.get("code", ERROR_CODES["INTERNAL"]), fatal.get("message", "the vault could not be encrypted"))
        if message.get("encrypted") is True:
            return message
    if process.returncode == 0:
        raise _internal("this HyperSynapse service cannot encrypt a vault; update it", "no encryption")
    raise _internal("the service stopped without an answer, so the vault may already be encrypted: keep the key and call encrypt_vault again",
                    "service exited", code=process.returncode)
