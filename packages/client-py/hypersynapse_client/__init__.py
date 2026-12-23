"""Python client for HyperSynapse: a local memory vault for apps that use a language model."""
from .aio import AsyncReflection, AsyncVault
from .encrypt import encrypt_vault
from .errors import ERROR_CODES, LINE_MAX_BYTES, PROTOCOL_VERSION, VaultError
from .process import VaultProcess
from .prompt import format_for_prompt, read_answer, reflection_prompt
from .reflection import Reflection
from .vault import Vault, create_vault

__version__ = "0.10.0"
__all__ = [
    "ERROR_CODES", "LINE_MAX_BYTES", "PROTOCOL_VERSION", "AsyncReflection", "AsyncVault", "Reflection", "Vault", "VaultError",
    "VaultProcess", "create_vault", "encrypt_vault", "format_for_prompt", "read_answer", "reflection_prompt",
]
