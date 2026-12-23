fn main() {
    // Commands listed here need a permission, so only the windows named in capabilities/ can call them.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["vault_call"])),
    )
    .expect("tauri build");
}
