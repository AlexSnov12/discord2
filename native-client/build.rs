//! Delay-load optional Windows graphics libraries so missing drivers do not prevent
//! the engine from starting. Link args from dependency build scripts do not reach
//! the final executable.

fn main() {
    println!("cargo:rerun-if-env-changed=DISCORD2_LIBVA_WIN32_DIR");
    println!("cargo:rerun-if-env-changed=DISCORD2_CUDA_WIN32_DIR");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_os == "windows" && target_env == "msvc" {
        let vaapi = std::env::var_os("DISCORD2_LIBVA_WIN32_DIR").is_some();
        let nvenc = std::env::var_os("DISCORD2_CUDA_WIN32_DIR").is_some();
        if vaapi {
            println!("cargo:rustc-link-arg=/DELAYLOAD:va.dll");
            println!("cargo:rustc-link-arg=/DELAYLOAD:va_win32.dll");
        }
        if nvenc {
            println!("cargo:rustc-link-arg=/DELAYLOAD:nvcuda.dll");
        }
        if vaapi || nvenc {
            println!("cargo:rustc-link-arg=delayimp.lib");
        }
    }
}
