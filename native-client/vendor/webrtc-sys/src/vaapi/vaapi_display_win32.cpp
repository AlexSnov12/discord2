// Discord 2: VAAPI display on Windows through Microsoft's D3D12-based libva driver
// (vaon12, NuGet "Microsoft.Direct3D.VideoAccelerationCompatibilityPack"). va.dll,
// va_win32.dll and vaon12_drv_video.dll are shipped next to the executable.
//
// Upstream's version selected adapters through DXCore and exited the process on errors;
// this one only reports success when the driver exposes an H.264 encode entrypoint, so
// callers can fall back to software.
//
// Adapter (Discord 2, 2.5.1): the engine (native-client/src/gpu.rs) lists candidate
// adapters in DISCORD2_VAAPI_ADAPTER_LUIDS ("<high>:<low>,..." in hex, Windows'
// high-performance order: the GPU games run on first). They are tried in order and the
// first with H.264 encode wins; it is cached for later encoders and written back to
// DISCORD2_VAAPI_ADAPTER_SELECTED for the engine's log. Without the variable (or when no
// candidate works) vaon12 picks its default adapter, as before. On a hybrid laptop the
// default is the integrated GPU, which also presents the game's frames.

#include "vaapi_display_win32.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include "rtc_base/logging.h"

namespace {

// Directory of the running executable, without a trailing separator.
std::string ExecutableDir() {
  std::vector<char> path(MAX_PATH);
  for (;;) {
    DWORD len = GetModuleFileNameA(nullptr, path.data(),
                                   static_cast<DWORD>(path.size()));
    if (len == 0) {
      return ".";
    }
    if (len < path.size()) {
      std::string full(path.data(), len);
      size_t sep = full.find_last_of("\\/");
      return sep == std::string::npos ? "." : full.substr(0, sep);
    }
    path.resize(path.size() * 2);
  }
}

// libva reads its configuration with GetEnvironmentVariableA, so setting the process
// environment here is enough. Values the user already set are kept (troubleshooting).
void SetDefaultEnv(const char* name, const std::string& value) {
  if (GetEnvironmentVariableA(name, nullptr, 0) == 0) {
    SetEnvironmentVariableA(name, value.c_str());
  }
}

bool SupportsH264Encode(VADisplay display) {
  int major = 0;
  int minor = 0;
  if (vaInitialize(display, &major, &minor) != VA_STATUS_SUCCESS) {
    RTC_LOG(LS_WARNING) << "vaInitialize failed (vaon12); is the D3D12 video "
                           "driver available?";
    return false;
  }
  RTC_LOG(LS_INFO) << "libva " << major << "." << minor << " ("
                   << (vaQueryVendorString(display)
                           ? vaQueryVendorString(display)
                           : "unknown vendor")
                   << ")";

  const VAProfile profiles[] = {VAProfileH264High, VAProfileH264Main,
                                VAProfileH264ConstrainedBaseline};
  int max_entrypoints = vaMaxNumEntrypoints(display);
  if (max_entrypoints <= 0) {
    return false;
  }
  std::vector<VAEntrypoint> entrypoints(static_cast<size_t>(max_entrypoints));
  for (VAProfile profile : profiles) {
    int count = 0;
    if (vaQueryConfigEntrypoints(display, profile, entrypoints.data(),
                                 &count) != VA_STATUS_SUCCESS) {
      continue;
    }
    for (int i = 0; i < count; ++i) {
      if (entrypoints[i] == VAEntrypointEncSlice ||
          entrypoints[i] == VAEntrypointEncSliceLP) {
        RTC_LOG(LS_INFO) << "vaon12 supports H.264 encode (profile " << static_cast<int>(profile)
                         << ", entrypoint " << static_cast<int>(entrypoints[i])
                         << ")";
        return true;
      }
    }
  }
  RTC_LOG(LS_WARNING) << "vaon12 exposes no H.264 encode entrypoint on this GPU";
  return false;
}

constexpr char kAdapterLuidsEnv[] = "DISCORD2_VAAPI_ADAPTER_LUIDS";
constexpr char kAdapterSelectedEnv[] = "DISCORD2_VAAPI_ADAPTER_SELECTED";

std::string FormatLuid(const LUID& luid) {
  char buf[32];
  std::snprintf(buf, sizeof(buf), "%08lx:%08lx",
                static_cast<unsigned long>(static_cast<DWORD>(luid.HighPart)),
                static_cast<unsigned long>(luid.LowPart));
  return buf;
}

// Parses "hhhhhhhh:llllllll,..." (hex); invalid entries are skipped.
std::vector<LUID> CandidateLuids() {
  std::vector<LUID> out;
  DWORD len = GetEnvironmentVariableA(kAdapterLuidsEnv, nullptr, 0);
  if (len == 0) {
    return out;
  }
  std::string value(len, '\0');
  len = GetEnvironmentVariableA(kAdapterLuidsEnv, value.data(), len);
  value.resize(len);
  size_t start = 0;
  while (start <= value.size()) {
    size_t end = value.find(',', start);
    if (end == std::string::npos) {
      end = value.size();
    }
    std::string item = value.substr(start, end - start);
    size_t colon = item.find(':');
    if (colon != std::string::npos && colon > 0 && colon + 1 < item.size()) {
      char* rest_high = nullptr;
      char* rest_low = nullptr;
      std::string high_str = item.substr(0, colon);
      std::string low_str = item.substr(colon + 1);
      unsigned long high = std::strtoul(high_str.c_str(), &rest_high, 16);
      unsigned long low = std::strtoul(low_str.c_str(), &rest_low, 16);
      if (rest_high && *rest_high == '\0' && rest_low && *rest_low == '\0') {
        LUID luid;
        luid.HighPart = static_cast<LONG>(static_cast<DWORD>(high));
        luid.LowPart = static_cast<DWORD>(low);
        out.push_back(luid);
      }
    }
    start = end + 1;
  }
  return out;
}

std::mutex g_adapter_mutex;
// Adapter that last opened with H.264 encode (reused by every encoder instance).
std::optional<LUID> g_selected_luid;

// Opens `luid` (nullptr = vaon12 default) and keeps it only with H.264 encode.
VADisplay TryOpen(const LUID* luid) {
  VADisplay display = vaGetDisplayWin32(luid);
  if (!display) {
    RTC_LOG(LS_WARNING) << "vaGetDisplayWin32 failed for adapter "
                        << (luid ? FormatLuid(*luid) : std::string("default"));
    return nullptr;
  }
  vaSetErrorCallback(display, nullptr, nullptr);
  vaSetInfoCallback(display, nullptr, nullptr);
  if (!SupportsH264Encode(display)) {
    vaTerminate(display);
    RTC_LOG(LS_INFO) << "Adapter "
                     << (luid ? FormatLuid(*luid) : std::string("default"))
                     << " has no D3D12 H.264 encode; trying the next one";
    return nullptr;
  }
  return display;
}

}  // namespace

namespace livekit_ffi {

VaapiDisplayWin32::VaapiDisplayWin32() : va_display_(nullptr) {
  SetDefaultEnv("LIBVA_DRIVER_NAME", "vaon12");
  SetDefaultEnv("LIBVA_DRIVERS_PATH", ExecutableDir());
}

bool VaapiDisplayWin32::Open() {
  std::lock_guard<std::mutex> lock(g_adapter_mutex);
  adapter_luid_.reset();
  if (g_selected_luid) {
    LUID luid = *g_selected_luid;
    va_display_ = TryOpen(&luid);
    if (va_display_) {
      adapter_luid_ = luid;
      return true;
    }
    g_selected_luid.reset();
  }
  for (const LUID& candidate : CandidateLuids()) {
    va_display_ = TryOpen(&candidate);
    if (va_display_) {
      g_selected_luid = candidate;
      adapter_luid_ = candidate;
      std::string selected = FormatLuid(candidate);
      SetEnvironmentVariableA(kAdapterSelectedEnv, selected.c_str());
      RTC_LOG(LS_INFO) << "vaon12 H.264 encoder on adapter " << selected;
      return true;
    }
  }
  // nullptr = let the driver pick the default adapter (pre-2.5.1 behaviour).
  va_display_ = TryOpen(nullptr);
  if (va_display_) {
    SetEnvironmentVariableA(kAdapterSelectedEnv, "default");
    return true;
  }
  SetEnvironmentVariableA(kAdapterSelectedEnv, nullptr);
  return false;
}

bool VaapiDisplayWin32::isOpen() const {
  return va_display_ != nullptr;
}

void VaapiDisplayWin32::Close() {
  // vaTerminate() is called by the owner (the encoder wrapper, or IsSupported()).
  va_display_ = nullptr;
  adapter_luid_.reset();
}

}  // namespace livekit_ffi
