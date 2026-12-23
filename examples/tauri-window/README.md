# tauri-window

The HyperSynapse vault window in a [Tauri](https://tauri.app) app. The page is the same one an Electron app shows; only the
bridge to the vault differs.

| File | What it shows |
|---|---|
| `src/hypersynapse.rs` | The least a Rust app needs to talk to the service: about 100 lines, without restarts |
| `src/main.rs` | The window, the bridge `window.vaultCall`, and closing the vault with the app |
| `capabilities/vault.json` | Only the window named `vault` may call the vault |

You need Rust, and what Tauri asks for on your system. Build the service and the page once, from the repository's folder:

```sh
npm install
npm run build:service
npm run build:ui
```

Then:

```sh
cd examples/tauri-window
cargo run -- path/to/some/vault.db
```

It creates the vault if there is none. A vault belongs to one app, so it does not open one that another app made.
