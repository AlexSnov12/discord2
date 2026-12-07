// Discord 2: VAAPI display on Windows through Microsoft's D3D12-based libva driver
// (vaon12, NuGet "Microsoft.Direct3D.VideoAccelerationCompatibilityPack"). va.dll,
// va_win32.dll and vaon12_drv_video.dll are shipped next to the executable.
//
// Upstream's version selected adapters through DXCore and exited the process on errors;
// this one lets vaon12 pick the default adapter and only reports success when the
// driver exposes an H.264 encode entrypoint, so callers can fall back to software.

#include "vaapi_display_win32.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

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

}  // namespace

namespace livekit_ffi {

VaapiDisplayWin32::VaapiDisplayWin32() : va_display_(nullptr) {
  SetDefaultEnv("LIBVA_DRIVER_NAME", "vaon12");
  SetDefaultEnv("LIBVA_DRIVERS_PATH", ExecutableDir());
}

bool VaapiDisplayWin32::Open() {
  // nullptr = let the driver pick the default adapter.
  va_display_ = vaGetDisplayWin32(nullptr);
  if (!va_display_) {
    RTC_LOG(LS_WARNING) << "vaGetDisplayWin32 failed";
    return false;
  }
  vaSetErrorCallback(va_display_, nullptr, nullptr);
  vaSetInfoCallback(va_display_, nullptr, nullptr);
  if (!SupportsH264Encode(va_display_)) {
    vaTerminate(va_display_);
    va_display_ = nullptr;
    return false;
  }
  return true;
}

bool VaapiDisplayWin32::isOpen() const {
  return va_display_ != nullptr;
}

void VaapiDisplayWin32::Close() {
  // vaTerminate() is called by the owner (the encoder wrapper, or IsSupported()).
  va_display_ = nullptr;
}

}  // namespace livekit_ffi
