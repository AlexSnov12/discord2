//! Windows: when webrtc-sys is built with VAAPI on D3D12 (DISCORD2_LIBVA_WIN32_DIR, see
//! vendor/webrtc-sys/build.rs), delay-load libva so the engine still starts when va.dll /
//! va_win32.dll are missing; webrtc-sys checks for them before calling into libva and then
//! falls back to software VP8. Link args from a dependency's build script do not reach the
//! final executable, so they live here.

fn main() {
    println!("cargo:rerun-if-env-changed=DISCORD2_LIBVA_WIN32_DIR");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_os == "windows"
        && target_env == "msvc"
        && std::env::var_os("DISCORD2_LIBVA_WIN32_DIR").is_some()
    {
        println!("cargo:rustc-link-arg=/DELAYLOAD:va.dll");
        println!("cargo:rustc-link-arg=/DELAYLOAD:va_win32.dll");
        println!("cargo:rustc-link-arg=delayimp.lib");
    }
}
