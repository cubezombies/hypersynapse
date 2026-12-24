"""The vault as an app uses it: one set of methods for its model, one for its user."""
from __future__ import annotations

import os
import threading
from typing import TYPE_CHECKING, Any, Callable, Mapping, Sequence

from .process import Key, VaultProcess
from .reflection import Reflection, run_reflection

# Each method and the protocol method behind it. The tests compare them with packages/protocol/fixtures/client-api.json.
MODEL_METHODS = {
    "write": "memory.write",
    "record_experience": "memory.writeExperience",
    "get": "memory.get",
    "list": "memory.list",
    "add_link": "links.add",
    "recall": "recall",
    "feedback": "recall.feedback",
    "set_given": "recall.given",
    "list_rules": "rules.list",
    "missing_embeddings": "embeddings.missing",
    "put_embeddings": "embeddings.put",
    "settings": "settings.get",
    "consolidation_candidates": "retention.candidates",
    "consolidate": "retention.consolidate",
    "next_reflection": "reflection.next",
    "answer_reflection": "reflection.answer",
    "release_reflection": "reflection.release",
}
USER_METHODS = {
    "hello": "hello",
    "write": "memory.write",
    "record_experience": "memory.writeExperience",
    "get": "memory.get",
    "list": "memory.list",
    "revise": "memory.revise",
    "history": "memory.history",
    "archive": "memory.archive",
    "restore": "memory.restore",
    "confirm": "memory.confirm",
    "delete": "memory.delete",
    "add_link": "links.add",
    "remove_link": "links.remove",
    "list_links": "links.list",
    "recall": "recall",
    "feedback": "recall.feedback",
    "explain_recall": "recall.explain",
    "list_rules": "rules.list",
    "approve_rule": "rules.approve",
    "reject_rule": "rules.reject",
    "demote_lesson": "lessons.demote",
    "lesson_proof": "lessons.proof",
    "learning_overview": "lessons.overview",
    "set_task_match": "lessons.setMatch",
    "keep_lesson": "lessons.keep",
    "correct_experience": "experience.correct",
    "mark_wrong": "wrong.mark",
    "undo_wrong": "wrong.undo",
    "resolve_wrong": "wrong.resolve",
    "missing_embeddings": "embeddings.missing",
    "put_embeddings": "embeddings.put",
    "list_events": "events.list",
    "graph_snapshot": "graph.snapshot",
    "graph_expand": "graph.expand",
    "brain_page": "brain.page",
    "brain_titles": "brain.titles",
    "brain_connections": "brain.connections",
    "brain_match": "brain.match",
    "catch_up": "catchup.get",
    "catch_up_seen": "catchup.seen",
    "export_vault": "vault.export",
    "import_vault": "vault.import",
    "settings": "settings.get",
    "set_settings": "settings.set",
    "run_housekeeping": "housekeeping.run",
    "housekeeping_status": "housekeeping.status",
    "undo_sweep": "housekeeping.undo",
    "preview_deletion": "housekeeping.previewDeletion",
    "health_status": "health.status",
    "check_health": "health.check",
    "dismiss_repair": "health.dismiss",
    "backup_now": "backup.now",
    "list_backups": "backup.list",
    "restore_backup": "backup.restore",
    "stop_reflection": "reflection.stop",
    "undo_reflection": "reflection.undo",
    "resolve_reflection": "reflection.resolve",
    "reflection_status": "reflection.status",
}


class _Api:
    __slots__ = ()

    if TYPE_CHECKING:
        def __getattr__(self, name: str) -> Callable[..., Any]: ...


def _method(name: str, rpc: str, call: Callable[[str, dict], Any], before: Mapping[str, Any], after: Mapping[str, Any]) -> staticmethod:
    def method(params: Mapping[str, Any] | None = None, /, **fields: Any) -> Any:
        return call(rpc, {**before, **(params or {}), **fields, **after})

    method.__name__ = method.__qualname__ = name
    method.__doc__ = f"`{rpc}` of the protocol. Give its parameters as keywords, as one dict, or both."
    return staticmethod(method)


def build_apis(call: Callable[[str, Any], Any]) -> tuple[Any, Any]:
    """The two APIs over one way to call the service. `call` lives in the methods only: no attribute leads to it."""
    forced = {"write": {"origin": "model", "trust": "untrusted"}, "record_experience": {"origin": "model"}}
    model = {n: _method(n, rpc, call, {}, forced.get(n, {})) for n, rpc in MODEL_METHODS.items()}
    user = {n: _method(n, rpc, call, {"origin": "user", "trust": "trusted"} if n == "write" else {},
                       {"origin": "user"} if n == "record_experience" else {}) for n, rpc in USER_METHODS.items()}

    def any_method(method: str, params: Mapping[str, Any] | None = None) -> Any:
        """Any method of the protocol by its own name."""
        return call(method, dict(params or {}))

    model_doc = """What the app's model may do, for example as its tools.

    Whatever is written here is stored as the model's and untrusted, whatever the parameters say, and a rule becomes a
    proposal for the user. The model cannot reach a user method by name from here. That guards against what a model asks
    for, not against Python code running in the app itself, which can always find its way.
    """
    make = lambda name, doc, methods: type(name, (_Api,), {"__slots__": (), "__doc__": doc, "__module__": __name__, **methods})()
    return make("ModelApi", model_doc, model), make("UserApi", "What the user may do, from the app's own code.", {**user, "call": staticmethod(any_method)})


class Vault:
    """An open vault. Use it in a `with` block, or call `close()`. All methods may be called from any thread."""

    def __init__(self, process: VaultProcess) -> None:
        self._process = process
        self._lock = threading.Lock()
        self._reflection: Reflection | None = None
        self.model_api, self.user_api = build_apis(process.call)

    @property
    def info(self) -> dict[str, Any]:
        """What the service said when it opened the vault."""
        return self._process.info

    def pid(self) -> int | None:
        """The service's process id. It changes after a restart, and is None while the service is down."""
        return self._process.pid()

    def start_reflection(self, *, ask: Callable[[str, threading.Event], str], embed: Callable[[str], Mapping[str, Any]] | None = None,
                         may_run: Callable[[], bool] | None = None) -> Reflection:
        """Let the app's model go over the vault while the user is away.

        `ask(prompt, cancelled)` calls the model and returns its text. Give it no tools and no other context, and stop
        when the event `cancelled` is set. `embed(text)` returns `{"modelId": ..., "vector": [...]}`, so that a lesson
        already known in other words is recognised. `may_run()` is asked before every task: False while the computer has
        better things to do. All three are called on threads of their own.
        Call `active()` on the result whenever the user does something. Only one can run at a time.
        """
        return self._start_reflection(ask=ask, embed=embed, may_run=may_run)

    def _start_reflection(self, **options: Any) -> Reflection:
        with self._lock:
            if self._reflection:
                raise RuntimeError("reflection is already running: stop() it first")
            self._reflection = run_reflection(self.model_api, self.user_api, on_stop=self._reflection_ended, **options)
            return self._reflection

    def _reflection_ended(self) -> None:
        with self._lock:
            self._reflection = None

    def close(self) -> None:
        """End reflection and the service. Does nothing the second time."""
        reflection = self._reflection
        if reflection:
            reflection.stop()
        self._process.close()

    def __enter__(self) -> Vault:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


def create_vault(*, command: str | os.PathLike, args: Sequence[str] = (), vault_path: str | os.PathLike, app_id: str,
                 key: Key | None = None, request_timeout: float = 30.0, max_restarts: int = 3,
                 on_log: Callable[[str], None] | None = None, defaults: Mapping[str, Any] | None = None,
                 cwd: str | os.PathLike | None = None, on_repair: Callable[[str], None] | None = None) -> Vault:
    """Open a vault, creating it when there is none. `command` is the HyperSynapse service. See `VaultProcess` for the rest."""
    process = VaultProcess(command=command, args=args, vault_path=vault_path, app_id=app_id, key=key, request_timeout=request_timeout,
                           max_restarts=max_restarts, on_log=on_log, defaults=defaults, cwd=cwd, on_repair=on_repair)
    try:
        process.start()
    except BaseException:
        process.close()
        raise
    return Vault(process)
