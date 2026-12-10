#include "vaapi_encoder_factory.h"

#include <cstdlib>
#include <initializer_list>
#include <string>
#include <memory>
#include <iostream>
#if !defined(_WIN32)
#include <dlfcn.h>
#endif

#include "h264_encoder_impl.h"
#include "rtc_base/logging.h"

#if defined(_WIN32)
#include "vaapi_display_win32.h"
using VaapiDisplay = livekit_ffi::VaapiDisplayWin32;
#elif defined(__linux__)
#include "vaapi_display_drm.h"
using VaapiDisplay = livekit_ffi::VaapiDisplayDrm;
#endif

namespace webrtc {

VAAPIVideoEncoderFactory::VAAPIVideoEncoderFactory() {
  std::map<std::string, std::string> baselineParameters = {
      {"profile-level-id", "42e01f"},
      {"level-asymmetry-allowed", "1"},
      {"packetization-mode", "1"},
  };
  // Discord 2 (patch 12, opt-in): DISCORD2_H264_PROFILE=main also offers H.264
  // Main (CABAC, ~10-15 % less bitrate for the same quality), listed first so it
  // wins the negotiation when the SFU and every receiver accept it. Off by
  // default until it has been checked against LiveKit and the browsers in use;
  // Constrained Baseline stays in the list as the fallback.
  const char* profile = std::getenv("DISCORD2_H264_PROFILE");
  if (profile != nullptr && std::string(profile) == "main") {
    std::map<std::string, std::string> mainParameters = {
        {"profile-level-id", "4d001f"},
        {"level-asymmetry-allowed", "1"},
        {"packetization-mode", "1"},
    };
    supported_formats_.push_back(SdpVideoFormat("H264", mainParameters));
    RTC_LOG(LS_INFO) << "VAAPI: offering H.264 Main before Constrained Baseline";
  }
  supported_formats_.push_back(SdpVideoFormat("H264", baselineParameters));
}

VAAPIVideoEncoderFactory::~VAAPIVideoEncoderFactory() {}

bool VAAPIVideoEncoderFactory::IsSupported() {
#if defined(_WIN32)
  // Discord 2: va.dll and va_win32.dll are delay-loaded (see native-client/build.rs),
  // so make sure they and the vaon12 driver are present before calling into libva.
  for (const char* dll : {"va.dll", "va_win32.dll", "vaon12_drv_video.dll"}) {
    HMODULE module = LoadLibraryExA(dll, nullptr, LOAD_LIBRARY_SEARCH_APPLICATION_DIR |
                                                      LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!module) {
      RTC_LOG(LS_INFO) << dll << " is not found; VAAPI (vaon12) disabled";
      return false;
    }
    FreeLibrary(module);
  }
#else
  // Ensure that libva and libva-drm are actually available for loading.
  // Otherwise, we will immediately abort.
  void* libva_ptr = dlopen("libva.so.2", RTLD_LAZY);
  if (!libva_ptr) {
    RTC_LOG(LS_INFO) << "libva.so.2 is not found";
    return false;
  }
  dlclose(libva_ptr);

  void* libvadrm_ptr = dlopen("libva-drm.so.2", RTLD_LAZY);
  if (!libvadrm_ptr) {
    RTC_LOG(LS_INFO) << "libva-drm.so.2 is not found";
    return false;
  }
  dlclose(libvadrm_ptr);
#endif

  // Check if VAAPI is supported by the environment.
  // This could involve checking if the VAAPI display can be opened.
  VaapiDisplay vaapi_display;
  if (!vaapi_display.Open()) {
    RTC_LOG(LS_WARNING) << "Failed to open VAAPI display.";
    return false;
  }

#if defined(_WIN32)
  vaTerminate(vaapi_display.display());
#endif
  vaapi_display.Close();
  // If we can open the VAAPI display, we consider it supported.
  std::cout << "VAAPI is supported." << std::endl;
  return true;
}

std::unique_ptr<VideoEncoder> VAAPIVideoEncoderFactory::Create(
    const Environment& env,
    const SdpVideoFormat& format) {
  // Check if the requested format is supported.
  for (const auto& supported_format : supported_formats_) {
    if (format.IsSameCodec(supported_format)) {
      // If the format is supported, create and return the encoder.
      return std::make_unique<VAAPIH264EncoderWrapper>(env, format);
    }
  }
  return nullptr;
}
std::vector<SdpVideoFormat> VAAPIVideoEncoderFactory::GetSupportedFormats()
    const {
  return supported_formats_;
}

std::vector<SdpVideoFormat> VAAPIVideoEncoderFactory::GetImplementations()
    const {
  return supported_formats_;
}

}  // namespace webrtc
