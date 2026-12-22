//! GPU adapter selection for hardware H.264 encoders and process priority while sharing.
//!
//! On Windows the VAAPI encoder runs on Microsoft's D3D12 libva driver (vaon12). Upstream
//! opened it with `vaGetDisplayWin32(nullptr)`, i.e. the *default* adapter. On a hybrid laptop
//! (Intel HD 630 = adapter 0 drives the screen, GTX 1050 runs the game) that encoded on the
//! Intel GPU, which also composes and presents every game frame: a real test showed the game
//! dropping from ~60 to 30 fps with `discord2-native-client` at 12 % of GPU 0.
//!
//! Since 2.5.1 the engine enumerates the adapters in Windows' own "high performance" order
//! (`IDXGIFactory6::EnumAdapterByGpuPreference`, the GPU games use), skips software adapters,
//! and hands the list to the patched `vaapi_display_win32.cpp` through
//! `DISCORD2_VAAPI_ADAPTER_LUIDS` (`"<high>:<low>,…"`, tried in order). The first adapter whose
//! D3D12 driver exposes H.264 encode wins (NVENC / AMF / Quick Sync hardware behind D3D12
//! Video); the C++ side writes it back in `DISCORD2_VAAPI_ADAPTER_SELECTED` and we log it.
//!
//! Overrides (troubleshooting / A-B tests): `DISCORD2_ENCODER_GPU` = `default` (let vaon12
//! pick, the pre-2.5.1 behaviour), `nvidia` / `amd` / `intel`, an adapter index from the log,
//! or part of its name. A user-set `DISCORD2_VAAPI_ADAPTER_LUIDS` is left alone.
//!
//! While a screen share is active the process runs at `BELOW_NORMAL_PRIORITY_CLASS` so capture
//! and encoding never compete with the game's threads; the audio callbacks register with MMCSS
//! ("Pro Audio", [`register_audio_thread`]) so voice stays glitch-free regardless of the class.
//! `DISCORD2_SHARE_PRIORITY=normal` disables the change. It is never lowered while the video is
//! encoded on the CPU (software VP8, or a GPU encoder fallen back to OpenH264): that only
//! starved the encoder against the game.

#![cfg_attr(not(windows), allow(dead_code))]

use tracing::info;
#[cfg(windows)]
use tracing::warn;

/// Env var read by vaon12 and Media Foundation: ordered candidate LUIDs.
pub const ADAPTER_LUIDS_ENV: &str = "DISCORD2_VAAPI_ADAPTER_LUIDS";
/// Env var written by `vaapi_display_win32.cpp`: LUID it opened, or `default`.
pub const ADAPTER_SELECTED_ENV: &str = "DISCORD2_VAAPI_ADAPTER_SELECTED";
pub const NVENC_ADAPTER_SELECTED_ENV: &str = "DISCORD2_NVENC_ADAPTER_SELECTED";
pub const MF_ADAPTER_SELECTED_ENV: &str = "DISCORD2_MF_ADAPTER_SELECTED";
/// User override of the encoder GPU.
pub const ENCODER_GPU_ENV: &str = "DISCORD2_ENCODER_GPU";
/// `normal` keeps the normal process priority while sharing.
pub const SHARE_PRIORITY_ENV: &str = "DISCORD2_SHARE_PRIORITY";

pub const VENDOR_NVIDIA: u32 = 0x10DE;
pub const VENDOR_AMD: u32 = 0x1002;
pub const VENDOR_INTEL: u32 = 0x8086;
pub const VENDOR_MICROSOFT: u32 = 0x1414;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GpuAdapter {
    /// Position in the high-performance enumeration (0 = the GPU games prefer).
    pub index: u32,
    pub name: String,
    pub vendor_id: u32,
    pub device_id: u32,
    pub luid_high: i32,
    pub luid_low: u32,
    pub dedicated_vram_mb: u64,
    pub software: bool,
}

impl GpuAdapter {
    pub fn luid_string(&self) -> String {
        format_luid(self.luid_high, self.luid_low)
    }

    pub fn vendor(&self) -> &'static str {
        vendor_name(self.vendor_id)
    }
}

pub fn format_luid(high: i32, low: u32) -> String {
    format!("{:08x}:{:08x}", high as u32, low)
}

fn parse_luid(value: &str) -> Option<(i32, u32)> {
    let (high, low) = value.split_once(':')?;
    if high.len() != 8 || low.len() != 8 {
        return None;
    }
    Some((
        u32::from_str_radix(high, 16).ok()? as i32,
        u32::from_str_radix(low, 16).ok()?,
    ))
}

fn hybrid_capture_adapter(adapters: &[GpuAdapter], selected: &str) -> Option<(i32, u32)> {
    let luid = parse_luid(selected)?;
    let mut hardware = adapters.iter().filter(|a| !a.software && a.vendor_id != VENDOR_MICROSOFT);
    // A single hardware adapter already uses the same GPU by default.
    if hardware.clone().count() > 1 && hardware.any(|a| (a.luid_high, a.luid_low) == luid) {
        Some(luid)
    } else {
        None
    }
}

/// Only direct D3D11 backends can benefit from putting WGC on the probed encoder GPU.
/// The reported LUID is per boot and comes from the successful backend probe.
#[cfg(windows)]
pub fn vaon12_direct_enabled() -> bool {
    std::env::var("DISCORD2_VAON12_DIRECT").as_deref() == Ok("1") &&
        std::env::var("DISCORD2_VAON12_NV12").as_deref() != Ok("0") &&
        std::env::var("DISCORD2_WGC_GPU_DIRECT").as_deref() != Ok("0") &&
        std::env::var("DISCORD2_WGC_GPU_CONVERSION").as_deref() != Ok("0") &&
        std::env::var(ADAPTER_SELECTED_ENV).ok().and_then(|value| parse_luid(&value)).is_some()
}

#[cfg(windows)]
pub fn capture_adapter_luid(backend: livekit::options::VideoEncoderBackend) -> Option<(i32, u32)> {
    use livekit::options::VideoEncoderBackend;
    if std::env::var("DISCORD2_WGC_GPU_ADAPTER").as_deref() == Ok("default") ||
        std::env::var("DISCORD2_WGC_GPU_DIRECT").as_deref() == Ok("0") ||
        std::env::var("DISCORD2_WGC_GPU_CONVERSION").as_deref() == Ok("0") {
        return None;
    }
    let selected_env = match backend {
        VideoEncoderBackend::Nvenc => NVENC_ADAPTER_SELECTED_ENV,
        VideoEncoderBackend::Hardware => MF_ADAPTER_SELECTED_ENV,
        VideoEncoderBackend::Vaapi if vaon12_direct_enabled() => ADAPTER_SELECTED_ENV,
        _ => return None,
    };
    let selected = std::env::var(selected_env).ok()?;
    let luid = hybrid_capture_adapter(&enumerate_adapters(), &selected)?;
    info!(?backend, luid = %selected, "WGC preferred encoder adapter");
    Some(luid)
}

pub fn vendor_name(vendor_id: u32) -> &'static str {
    match vendor_id {
        VENDOR_NVIDIA => "nvidia",
        VENDOR_AMD => "amd",
        VENDOR_INTEL => "intel",
        VENDOR_MICROSOFT => "microsoft",
        _ => "other",
    }
}

/// What the encoder should try, in order. `None` = let vaon12 pick its default adapter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EncoderAdapterPlan {
    Default,
    Ordered(Vec<GpuAdapter>),
}

/// Orders the candidate adapters for the encoder. `adapters` must already be in Windows'
/// high-performance order. Software adapters (WARP / Basic Render) never encode.
pub fn plan_encoder_adapters(adapters: &[GpuAdapter], override_spec: Option<&str>) -> EncoderAdapterPlan {
    let mut hw: Vec<GpuAdapter> = adapters
        .iter()
        .filter(|a| !a.software && a.vendor_id != VENDOR_MICROSOFT)
        .cloned()
        .collect();
    if hw.is_empty() {
        return EncoderAdapterPlan::Default;
    }
    let spec = override_spec.map(str::trim).filter(|s| !s.is_empty());
    if let Some(spec) = spec {
        let lower = spec.to_ascii_lowercase();
        if lower == "default" || lower == "auto-default" {
            return EncoderAdapterPlan::Default;
        }
        let matches = |a: &GpuAdapter| -> bool {
            if let Ok(idx) = lower.parse::<u32>() {
                return a.index == idx;
            }
            a.vendor() == lower || a.name.to_ascii_lowercase().contains(&lower)
        };
        if let Some(pos) = hw.iter().position(matches) {
            let preferred = hw.remove(pos);
            hw.insert(0, preferred);
        }
    }
    EncoderAdapterPlan::Ordered(hw)
}

/// Value for [`ADAPTER_LUIDS_ENV`].
pub fn luids_env_value(adapters: &[GpuAdapter]) -> String {
    adapters
        .iter()
        .map(GpuAdapter::luid_string)
        .collect::<Vec<_>>()
        .join(",")
}

/// Should the process drop to below-normal priority while sharing? Never when the video
/// is encoded on the CPU (software VP8, or a GPU encoder fallen back to OpenH264): a lower
/// class then only starves the encoder (and WebRTC's audio/network threads) against the
/// game, which is how a 1080p share ended at 320x180 (P7).
pub fn lower_priority_while_sharing(spec: Option<&str>, software_encoder: bool) -> bool {
    !software_encoder
        && !matches!(
            spec.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
            Some("normal") | Some("off") | Some("0")
        )
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub fn enumerate_adapters() -> Vec<GpuAdapter> {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter1, IDXGIFactory1, IDXGIFactory6, DXGI_ADAPTER_FLAG_SOFTWARE,
        DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
    };
    use windows::core::Interface;

    let factory: IDXGIFactory1 = match unsafe { CreateDXGIFactory1() } {
        Ok(f) => f,
        Err(err) => {
            warn!(error = %err, "DXGI factory unavailable; encoder GPU left to the driver");
            return Vec::new();
        }
    };
    let preferred = factory.cast::<IDXGIFactory6>().ok();
    let mut out = Vec::new();
    for index in 0u32..16 {
        let adapter: IDXGIAdapter1 = match unsafe {
            if let Some(preferred) = &preferred {
                preferred.EnumAdapterByGpuPreference(index, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE)
            } else {
                factory.EnumAdapters1(index)
            }
        } {
            Ok(a) => a,
            Err(_) => break, // DXGI_ERROR_NOT_FOUND: end of the list
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        let len = desc.Description.iter().position(|&c| c == 0).unwrap_or(desc.Description.len());
        out.push(GpuAdapter {
            index,
            name: String::from_utf16_lossy(&desc.Description[..len]).trim().to_string(),
            vendor_id: desc.VendorId,
            device_id: desc.DeviceId,
            luid_high: desc.AdapterLuid.HighPart,
            luid_low: desc.AdapterLuid.LowPart,
            dedicated_vram_mb: (desc.DedicatedVideoMemory as u64) / (1024 * 1024),
            software: (desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32)) != 0,
        });
    }
    out
}

#[cfg(not(windows))]
pub fn enumerate_adapters() -> Vec<GpuAdapter> {
    Vec::new()
}

static ADAPTERS: std::sync::OnceLock<Vec<GpuAdapter>> = std::sync::OnceLock::new();

/// Enumerates the GPUs once, logs them and tells Windows H.264 backends which adapters to try.
/// Must run before the first `VideoEncoderBackend::list_available()` / peer connection
/// factory (it is called from `main`). No-op outside Windows.
pub fn configure_encoder_adapter() {
    if !cfg!(windows) {
        return;
    }
    let adapters = ADAPTERS.get_or_init(enumerate_adapters);
    // These values are probe results, never persistent user preferences.
    std::env::remove_var(NVENC_ADAPTER_SELECTED_ENV);
    std::env::remove_var(MF_ADAPTER_SELECTED_ENV);
    for a in adapters {
        info!(
            index = a.index,
            name = %a.name,
            vendor = a.vendor(),
            vendor_id = %format!("{:#06x}", a.vendor_id),
            device_id = %format!("{:#06x}", a.device_id),
            luid = %a.luid_string(),
            vram_mb = a.dedicated_vram_mb,
            software = a.software,
            "GPU adapter (high-performance order)"
        );
    }
    if std::env::var_os(ADAPTER_LUIDS_ENV).is_some() {
        info!(
            value = ?std::env::var(ADAPTER_LUIDS_ENV).ok(),
            "{ADAPTER_LUIDS_ENV} set by the user; keeping it"
        );
        return;
    }
    let override_spec = std::env::var(ENCODER_GPU_ENV).ok();
    match plan_encoder_adapters(adapters, override_spec.as_deref()) {
        EncoderAdapterPlan::Default => {
            info!(override_spec = ?override_spec, "H.264 encoder GPU: driver default adapter");
        }
        EncoderAdapterPlan::Ordered(order) => {
            let value = luids_env_value(&order);
            info!(
                order = ?order.iter().map(|a| format!("{} ({})", a.name, a.luid_string())).collect::<Vec<_>>(),
                override_spec = ?override_spec,
                "H.264 encoder GPU candidates (vaon12 and Media Foundation)"
            );
            // Read by vaon12 and Media Foundation before any encoder or factory exists.
            std::env::set_var(ADAPTER_LUIDS_ENV, value);
        }
    }
}

/// Steam Deck model from the DMI strings (`/sys/class/dmi/id`): `Valve` + `Jupiter` (LCD)
/// or `Galileo` (OLED). Same rule as the desktop shell (`desktop/src/deviceInfo.js`).
pub fn steam_deck_model(vendor: &str, product: &str) -> Option<&'static str> {
    if !vendor.trim().eq_ignore_ascii_case("valve") {
        return None;
    }
    match product.trim().to_ascii_lowercase().as_str() {
        "jupiter" => Some("lcd"),
        "galileo" => Some("oled"),
        _ => None,
    }
}

/// Linux: logs the machine (DMI), the VA-API overrides and the DRM render nodes once at
/// startup, so a log from another machine (e.g. a Steam Deck) says what it ran on. The VA
/// driver itself comes from the system: the AppImage does not bundle libva.
pub fn log_host_device() {
    if !cfg!(target_os = "linux") {
        return;
    }
    let dmi = |name: &str| {
        std::fs::read_to_string(format!("/sys/class/dmi/id/{name}"))
            .map(|s| s.trim().chars().take(128).collect::<String>())
            .unwrap_or_default()
    };
    let vendor = dmi("sys_vendor");
    let product = dmi("product_name");
    let mut render_nodes: Vec<String> = std::fs::read_dir("/dev/dri")
        .map(|dir| {
            dir.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with("renderD"))
                .collect()
        })
        .unwrap_or_default();
    render_nodes.sort();
    let env = |name: &str| std::env::var(name).unwrap_or_default();
    info!(
        vendor = %vendor,
        product = %product,
        steam_deck = steam_deck_model(&vendor, &product).unwrap_or("no"),
        render_nodes = ?render_nodes,
        libva_driver_name = %env("LIBVA_DRIVER_NAME"),
        libva_drivers_path = %env("LIBVA_DRIVERS_PATH"),
        appimage = std::env::var_os("APPIMAGE").is_some(),
        "Host device"
    );
}

/// Logs which adapter vaon12 actually opened (after `list_available()` probed it).
pub fn log_selected_encoder_adapter(backend: &str) {
    if !cfg!(windows) {
        return;
    }
    let selected = std::env::var(ADAPTER_SELECTED_ENV).ok();
    let adapters = ADAPTERS.get().map(Vec::as_slice).unwrap_or(&[]);
    let adapter = selected
        .as_deref()
        .and_then(|luid| adapters.iter().find(|a| a.luid_string().eq_ignore_ascii_case(luid)));
    match (selected.as_deref(), adapter) {
        (_, Some(a)) => info!(
            backend,
            gpu = %a.name,
            vendor = a.vendor(),
            luid = %a.luid_string(),
            index = a.index,
            "Screen-share encoder GPU selected"
        ),
        (Some(other), None) => info!(backend, selected = other, "Screen-share encoder GPU selected"),
        (None, None) => info!(
            backend,
            "Screen-share encoder GPU: none (no vaon12 adapter with H.264 encode; software or other backend)"
        ),
    }
}

/// Lowers (or restores) the whole process priority class while a screen share runs.
/// `software_encoder` = the share is (or has fallen back to being) encoded on the CPU:
/// keep (or go back to) the normal class.
pub fn set_sharing_priority(sharing: bool, software_encoder: bool) {
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::{
            GetCurrentProcess, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
        };
        let spec = std::env::var(SHARE_PRIORITY_ENV).ok();
        let lower = sharing && lower_priority_while_sharing(spec.as_deref(), software_encoder);
        if sharing && !lower {
            info!(
                software_encoder,
                "Process priority kept normal while sharing ({SHARE_PRIORITY_ENV}={spec:?})"
            );
        }
        let class = if lower { BELOW_NORMAL_PRIORITY_CLASS } else { NORMAL_PRIORITY_CLASS };
        match unsafe { SetPriorityClass(GetCurrentProcess(), class) } {
            Ok(()) => info!(
                priority = if lower { "below_normal" } else { "normal" },
                "Process priority class set (screen share {})",
                if sharing { "active" } else { "stopped" }
            ),
            Err(err) => warn!(error = %err, "SetPriorityClass failed"),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (sharing, software_encoder);
    }
}

/// Registers the calling audio thread with MMCSS ("Pro Audio") once. Called from the cpal
/// callbacks, so voice keeps a real-time priority even while the process class is lowered.
pub fn register_audio_thread() {
    #[cfg(target_os = "linux")]
    crate::audio_rt::promote_current_thread();
    #[cfg(windows)]
    {
        use std::cell::Cell;
        thread_local! {
            static DONE: Cell<bool> = const { Cell::new(false) };
        }
        DONE.with(|done| {
            if done.get() {
                return;
            }
            done.set(true);
            let mut task_index = 0u32;
            // The handle is intentionally kept for the thread's lifetime.
            if let Err(err) = unsafe {
                windows::Win32::System::Threading::AvSetMmThreadCharacteristicsW(
                    windows::core::w!("Pro Audio"),
                    &mut task_index,
                )
            } {
                warn!(error = %err, "AvSetMmThreadCharacteristicsW(Pro Audio) failed");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter(index: u32, name: &str, vendor_id: u32, software: bool) -> GpuAdapter {
        GpuAdapter {
            index,
            name: name.to_string(),
            vendor_id,
            device_id: 0,
            luid_high: 0,
            luid_low: 0x1000 + index,
            dedicated_vram_mb: 0,
            software,
        }
    }

    /// HP Pavilion Power 15: DXGI's high-performance order puts the GTX 1050 first.
    fn hybrid_laptop() -> Vec<GpuAdapter> {
        vec![
            adapter(0, "NVIDIA GeForce GTX 1050", VENDOR_NVIDIA, false),
            adapter(1, "Intel(R) HD Graphics 630", VENDOR_INTEL, false),
            adapter(2, "Microsoft Basic Render Driver", VENDOR_MICROSOFT, true),
        ]
    }

    fn names(plan: &EncoderAdapterPlan) -> Vec<String> {
        match plan {
            EncoderAdapterPlan::Default => vec!["<default>".into()],
            EncoderAdapterPlan::Ordered(v) => v.iter().map(|a| a.name.clone()).collect(),
        }
    }

    #[test]
    fn hybrid_laptop_encodes_on_the_discrete_gpu_first_then_falls_back() {
        let plan = plan_encoder_adapters(&hybrid_laptop(), None);
        assert_eq!(names(&plan), ["NVIDIA GeForce GTX 1050", "Intel(R) HD Graphics 630"]);
    }

    #[test]
    fn capture_uses_the_probed_luid_even_if_the_other_gpu_is_preferred() {
        let adapters = hybrid_laptop();
        assert_eq!(hybrid_capture_adapter(&adapters, &adapters[1].luid_string()), Some((0, 0x1001)));
        assert_eq!(hybrid_capture_adapter(&adapters, &adapters[0].luid_string()), Some((0, 0x1000)));
        assert_eq!(hybrid_capture_adapter(&adapters, &adapters[2].luid_string()), None);
        assert_eq!(hybrid_capture_adapter(&adapters, "00000000:00009999"), None);
        assert_eq!(hybrid_capture_adapter(&adapters[..1], &adapters[0].luid_string()), None);
        assert_eq!(hybrid_capture_adapter(&adapters[1..], &adapters[1].luid_string()), None);
    }

    #[test]
    fn overrides_pick_vendor_index_name_or_default() {
        let a = hybrid_laptop();
        assert_eq!(names(&plan_encoder_adapters(&a, Some("intel")))[0], "Intel(R) HD Graphics 630");
        assert_eq!(names(&plan_encoder_adapters(&a, Some(" 1 ")))[0], "Intel(R) HD Graphics 630");
        assert_eq!(names(&plan_encoder_adapters(&a, Some("gtx")))[0], "NVIDIA GeForce GTX 1050");
        assert_eq!(plan_encoder_adapters(&a, Some("default")), EncoderAdapterPlan::Default);
        // Unknown override: keep the automatic order.
        assert_eq!(names(&plan_encoder_adapters(&a, Some("amd")))[0], "NVIDIA GeForce GTX 1050");
        assert_eq!(names(&plan_encoder_adapters(&a, Some("")))[0], "NVIDIA GeForce GTX 1050");
    }

    #[test]
    fn software_only_or_empty_means_driver_default() {
        assert_eq!(plan_encoder_adapters(&[], None), EncoderAdapterPlan::Default);
        let warp = [adapter(0, "Microsoft Basic Render Driver", VENDOR_MICROSOFT, true)];
        assert_eq!(plan_encoder_adapters(&warp, None), EncoderAdapterPlan::Default);
    }

    #[test]
    fn luid_env_value_format_matches_the_cpp_parser() {
        let mut a = adapter(0, "x", VENDOR_NVIDIA, false);
        a.luid_high = 0;
        a.luid_low = 0x0001_2c3f;
        let mut b = adapter(1, "y", VENDOR_INTEL, false);
        b.luid_high = -1;
        b.luid_low = 0xdead_beef;
        assert_eq!(luids_env_value(&[a, b]), "00000000:00012c3f,ffffffff:deadbeef");
        assert_eq!(parse_luid("ffffffff:deadbeef"), Some((-1, 0xdead_beef)));
        assert_eq!(parse_luid("default"), None);
        assert_eq!(parse_luid("00000000:invalid!"), None);
        assert_eq!(parse_luid("1:2"), None);
    }

    #[test]
    fn share_priority_spec() {
        assert!(lower_priority_while_sharing(None, false));
        assert!(lower_priority_while_sharing(Some("below_normal"), false));
        assert!(!lower_priority_while_sharing(Some("normal"), false));
        assert!(!lower_priority_while_sharing(Some(" OFF "), false));
        assert!(!lower_priority_while_sharing(Some("0"), false));
        // P7: a CPU encoder keeps the normal class whatever the setting.
        assert!(!lower_priority_while_sharing(None, true));
        assert!(!lower_priority_while_sharing(Some("below_normal"), true));
    }

    #[test]
    fn steam_deck_is_recognised_from_dmi() {
        assert_eq!(steam_deck_model("Valve\n", "Jupiter\n"), Some("lcd"));
        assert_eq!(steam_deck_model("Valve", "Galileo"), Some("oled"));
        assert_eq!(steam_deck_model("Valve", "Index"), None);
        assert_eq!(steam_deck_model("LENOVO", "Jupiter"), None);
        assert_eq!(steam_deck_model("", ""), None);
    }
}
