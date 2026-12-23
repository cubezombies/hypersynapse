"""Python client for Engram: a local memory vault for apps that use a language model."""
from .errors import ERROR_CODES, LINE_MAX_BYTES, PROTOCOL_VERSION, VaultError
from .prompt import format_for_prompt, read_answer, reflection_prompt

__version__ = "0.7.0"
__all__ = [
    "ERROR_CODES", "LINE_MAX_BYTES", "PROTOCOL_VERSION", "VaultError",
    "format_for_prompt", "read_answer", "reflection_prompt",
]
