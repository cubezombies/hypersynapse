//! Shows the HyperSynapse vault window in a Tauri app: `cargo run -- [path to a vault]`
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod hypersynapse;

use hypersynapse::Vault;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::{Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};

/// The page calls `window.vaultCall(method, params)` for everything it shows and does.
const BRIDGE: &str = "window.vaultCall = (method, params) => window.__TAURI_INTERNALS__.invoke('vault_call', { method, params });";

/// Everything the user may do in their vault. `capabilities/vault.json` gives it to the vault window only.
/// `async` runs it off the main thread, so a slow answer does not freeze the app.
#[tauri::command(async)]
fn vault_call(vault: State<'_, Vault>, method: String, params: Value) -> Result<Value, Value> {
    vault.call(&method, params)
}

fn main() {
    let service = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/service/dist").join(if cfg!(windows) { "hypersynapse-service.exe" } else { "hypersynapse-service" });

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![vault_call])
        .setup(move |app| {
            let path = match std::env::args_os().nth(1) {
                Some(path) => PathBuf::from(path),
                None => app.path().app_data_dir()?.join("vault.db"),
            };
            if let Some(folder) = path.parent() {
                std::fs::create_dir_all(folder)?;
            }
            let vault = Vault::open(&service, &path, "tauri-window").map_err(|e| e["message"].as_str().unwrap_or("the vault could not be opened").to_owned())?;
            app.manage(vault);
            WebviewWindowBuilder::new(app, "vault", WebviewUrl::default())
                .title("Memory")
                .inner_size(1200.0, 800.0)
                .initialization_script(BRIDGE)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app could not start")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(vault) = app.try_state::<Vault>() {
                    vault.close();
                }
            }
        });
}
