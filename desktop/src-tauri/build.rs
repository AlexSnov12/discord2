fn main() {
    // Declaring an app manifest makes `native_ipc_request` subject to the ACL, so it is only
    // reachable from origins granted `allow-native-ipc-request` in `capabilities/`.
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["native_ipc_request"]),
        ),
    )
    .expect("failed to run tauri-build");
}
