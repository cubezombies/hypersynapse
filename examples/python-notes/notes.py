"""A small notes app with an encrypted HyperSynapse vault.

    python notes.py add "The boiler code is 4711 blue"
    python notes.py ask boiler
    python notes.py learn

`ask` prints the text an app would put into its model's prompt. There is no model here: that part is yours.
"""
import argparse
import getpass
import hashlib
import json
import os
import secrets
import sys
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPOSITORY / "packages" / "client-py"))  # an app of your own installs the package instead

from hypersynapse_client import ERROR_CODES, VaultError, create_vault, format_for_prompt  # noqa: E402

SERVICE = REPOSITORY / "packages" / "service" / "dist" / ("hypersynapse-service.exe" if os.name == "nt" else "hypersynapse-service")


def mask(password: str, salt: bytes) -> bytes:
    """32 bytes from the password. Slow on purpose, so that guessing passwords is slow too."""
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64 * 1024 * 1024, dklen=32)


def vault_key(file: Path, password: str) -> bytes:
    """The vault's key, hidden behind the password in `file`. Made on the first call.

    The key is random, and the password only hides it: a new password would not mean encrypting the vault again.
    Python's standard library has no AES, so the key is combined with a mask made from the password and a salt that is
    used once. With a crypto library in your app, use AES-GCM. The system's credential store is better still.

    Whoever loses this file loses the notes, even with the password.
    """
    if file.exists():
        stored = json.loads(file.read_text("utf-8"))
        hidden, salt = bytes.fromhex(stored["key"]), bytes.fromhex(stored["salt"])
        return bytes(a ^ b for a, b in zip(hidden, mask(password, salt)))

    key, salt = secrets.token_bytes(32), secrets.token_bytes(16)
    hidden = bytes(a ^ b for a, b in zip(key, mask(password, salt)))
    # Safely on the disk before the vault is made: a vault whose key is lost cannot be opened by anyone.
    new = file.with_suffix(".new")
    with new.open("w", encoding="utf-8") as f:
        json.dump({"key": hidden.hex(), "salt": salt.hex()}, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(new, file)
    return key


def add(vault, text: str) -> None:
    # The user typed this, so it goes through user_api and is trusted. What a model writes goes through model_api.
    vault.user_api.write(kind="knowledge", title=text[:300], body=text)
    print("Noted.")


def ask(vault, question: str) -> None:
    recall = vault.model_api.recall(query=question, tokenBudget=2000)
    print(format_for_prompt(recall) or "Nothing about that yet.")


def learn(vault) -> None:
    """What an app does after its model has finished a task, and how a lesson earns its place in the prompt."""
    done = vault.model_api.record_experience(
        situation="The reminder came a day early",
        approach="Compared the stored date with the one shown.",
        outcome="success",
        takeaway={"title": "Check time zones first", "body": "The stored date was right; the conversion was not."},
    )
    lesson = done["lesson"]["memory"]["id"]
    # Say so each time a lesson helped. After a few times it is proven, and comes along with every recall.
    for _ in range(5):
        vault.model_api.feedback(memoryIds=[lesson], helpful=True)
        recall = vault.model_api.recall(query="reminder")
        if recall["lessons"]:
            break
    print(format_for_prompt(recall))


def main() -> int:
    parser = argparse.ArgumentParser(description="Notes in an encrypted HyperSynapse vault.")
    parser.add_argument("--data", type=Path, default=Path("notes-data"), help="folder for the vault and its key file")
    parser.add_argument("--service", type=Path, default=SERVICE, help="the HyperSynapse service program")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("add", help="keep a note").add_argument("text")
    commands.add_parser("ask", help="show what a model would be given").add_argument("question")
    commands.add_parser("learn", help="record a finished task and what it taught")
    options = parser.parse_args()

    password = os.environ.get("NOTES_PASSWORD") or getpass.getpass("Password: ")
    options.data.mkdir(parents=True, exist_ok=True)
    try:
        key = vault_key(options.data / "key.json", password)
        with create_vault(command=options.service, vault_path=options.data / "vault.db", app_id="python-notes", key=key) as vault:
            if options.command == "add":
                add(vault, options.text)
            elif options.command == "ask":
                ask(vault, options.question)
            else:
                learn(vault)
    except VaultError as error:
        print("Wrong password." if error.code == ERROR_CODES["KEY_WRONG"] else error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
