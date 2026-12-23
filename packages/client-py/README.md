# engram-client

The Python client for [Engram](../../README.md), a private, local memory for apps built on language models. It starts the
Engram service, restarts it if it fails, and formats memories for the prompt. It needs Python 3.10 or later and nothing
else.

```sh
pip install ./packages/client-py
```

```python
from engram_client import create_vault, format_for_prompt

with create_vault(command="path/to/engram-service.exe", vault_path="path/to/vault.db", app_id="my-app") as vault:
    recalled = vault.model_api.recall(query=user_message, tokenBudget=2000)
    system_prompt += format_for_prompt(recalled)
```

`AsyncVault` offers the same for asyncio. The [guide](../../docs/integration.md#11-using-engram-from-python) covers what
differs from TypeScript, and [python-notes](../../examples/python-notes) is a small app to read and run.
