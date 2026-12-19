#include "nvidia_encoder_factory.h"

#include <algorithm>
#include <cstring>
#include <memory>
#include <vector>

#include "cuda_context.h"
#include "h264_encoder_impl.h"
#include "h265_encoder_impl.h"
#include "nvEncodeAPI.h"
#include "rtc_base/logging.h"

#if defined(_WIN32)
#include "../windows_adapter_luid.h"
#include <mutex>
#else
#include <dlfcn.h>
#endif

namespace webrtc {

#if defined(_WIN32)
namespace {
// Cache only a successful H.264 probe. All encoder factories use the same
// ordinal, while the application's NVDEC context remains independent.
std::mutex encoder_mutex;
int selected_ordinal = -1;
livekit_ffi::CudaContext encoder_context;

std::optional<LUID> CudaAdapterLuid(CUdevice device) {
  // Older or non-WDDM CUDA drivers may not expose a DXGI LUID. They still
  // remain candidates for the existing CUDA encode/upload path.
  const auto module = GetModuleHandleW(L"nvcuda.dll");
  if (!module) return std::nullopt;
  using GetLuid = CUresult(CUDAAPI*)(char*, unsigned int*, CUdevice);
  const auto get_luid = reinterpret_cast<GetLuid>(GetProcAddress(module, "cuDeviceGetLuid"));
  if (!get_luid) return std::nullopt;
  char bytes[8]{};
  unsigned int node_mask = 0;
  if (get_luid(bytes, &node_mask, device) != CUDA_SUCCESS) return std::nullopt;
  LUID luid{};
  static_assert(sizeof(luid) == sizeof(bytes));
  std::memcpy(&luid, bytes, sizeof(luid));
  return luid;
}

std::vector<int> EncoderOrdinals() {
  const auto preferred = livekit_ffi::CandidateAdapters();
  int count = 0;
  if (cuDeviceGetCount(&count) != CUDA_SUCCESS) return {};
  struct Candidate { int ordinal; size_t rank; };
  std::vector<Candidate> candidates;
  for (int ordinal = 0; ordinal < count; ++ordinal) {
    CUdevice device;
    if (cuDeviceGet(&device, ordinal) != CUDA_SUCCESS) continue;
    const auto luid = CudaAdapterLuid(device);
    const auto match = std::find_if(preferred.begin(), preferred.end(), [&](const LUID& item) {
      return luid && livekit_ffi::SameAdapter(*luid, item);
    });
    candidates.push_back({ordinal, static_cast<size_t>(match - preferred.begin())});
  }
  std::stable_sort(candidates.begin(), candidates.end(), [](const Candidate& a, const Candidate& b) {
    return a.rank < b.rank;
  });
  std::vector<int> ordinals;
  for (const auto& candidate : candidates) ordinals.push_back(candidate.ordinal);
  return ordinals;
}
}  // namespace
#endif

NvidiaVideoEncoderFactory::NvidiaVideoEncoderFactory() {
  std::map<std::string, std::string> baselineParameters = {
      {"profile-level-id", "42e01f"},
      {"level-asymmetry-allowed", "1"},
      {"packetization-mode", "1"},
  };
  supported_formats_.push_back(SdpVideoFormat("H264", baselineParameters));

  // Advertise HEVC/H265 with default parameters.
  supported_formats_.push_back(SdpVideoFormat("H265"));
  // Some stacks use 'HEVC' name.
  supported_formats_.push_back(SdpVideoFormat("HEVC"));

  /*std::map<std::string, std::string> highParameters = {
      {"profile-level-id", "4d0032"},
      {"level-asymmetry-allowed", "1"},
      {"packetization-mode", "1"},
  };

  supported_formats_.push_back(SdpVideoFormat("H264", highParameters));
  */
}

NvidiaVideoEncoderFactory::~NvidiaVideoEncoderFactory() {}

bool NvidiaVideoEncoderFactory::IsSupported() {
#if defined(_WIN32)
  std::lock_guard<std::mutex> lock(encoder_mutex);
  if (selected_ordinal >= 0) return true;
#endif
  if (!livekit_ffi::CudaContext::IsAvailable()) {
    RTC_LOG(LS_WARNING) << "CUDA is not available, NVENC disabled.";
    return false;
  }

  // CUDA being available does NOT imply NVENC is present. Compute-only GPUs
  // (H100, A100, etc.) have full CUDA support but no encode hardware.
  // Probe the NVENC library and try to open a session to be sure.
#if defined(_WIN32)
  HMODULE hModule = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr,
                                  LOAD_LIBRARY_SEARCH_SYSTEM32);
#else
  void* hModule = dlopen("libnvidia-encode.so.1", RTLD_LAZY);
#endif
  if (!hModule) {
    RTC_LOG(LS_WARNING) << "NVENC driver library is not available.";
    return false;
  }
  const auto symbol = [hModule](const char* name) {
#if defined(_WIN32)
    return GetProcAddress(hModule, name);
#else
    return dlsym(hModule, name);
#endif
  };
  auto NvEncodeAPIGetMaxSupportedVersion =
      reinterpret_cast<NVENCSTATUS(NVENCAPI*)(uint32_t*)>(
          symbol("NvEncodeAPIGetMaxSupportedVersion"));
  auto NvEncodeAPICreateInstance =
      reinterpret_cast<NVENCSTATUS(NVENCAPI*)(NV_ENCODE_API_FUNCTION_LIST*)>(
          symbol("NvEncodeAPICreateInstance"));

  bool supported = false;

  do {
    if (!NvEncodeAPIGetMaxSupportedVersion || !NvEncodeAPICreateInstance) {
      RTC_LOG(LS_WARNING) << "NVENC API entry points not found in library.";
      break;
    }

    uint32_t maxVersion = 0;
    if (NvEncodeAPIGetMaxSupportedVersion(&maxVersion) != NV_ENC_SUCCESS) {
      RTC_LOG(LS_WARNING) << "NvEncodeAPIGetMaxSupportedVersion failed.";
      break;
    }

    uint32_t currentVersion =
        (NVENCAPI_MAJOR_VERSION << 4) | NVENCAPI_MINOR_VERSION;
    if (currentVersion > maxVersion) {
      RTC_LOG(LS_WARNING) << "NVENC driver version too old: driver supports "
                          << maxVersion << ", SDK requires " << currentVersion;
      break;
    }

    NV_ENCODE_API_FUNCTION_LIST fnList = {NV_ENCODE_API_FUNCTION_LIST_VER};
    if (NvEncodeAPICreateInstance(&fnList) != NV_ENC_SUCCESS) {
      RTC_LOG(LS_WARNING) << "NvEncodeAPICreateInstance failed.";
      break;
    }

    // Verify H.264 on each Windows CUDA adapter, in the DXGI preference
    // order. The CUDA ordinal and DXGI index need not refer to the same GPU.
    CUresult cuRes = cuInit(0);
    if (cuRes != CUDA_SUCCESS) {
      RTC_LOG(LS_WARNING) << "cuInit failed during NVENC probe.";
      break;
    }

#if defined(_WIN32)
    const auto ordinals = EncoderOrdinals();
#else
    const std::vector<int> ordinals{0};
#endif
    for (int ordinal : ordinals) {
      CUdevice cuDevice;
      cuRes = cuDeviceGet(&cuDevice, ordinal);
      if (cuRes != CUDA_SUCCESS) {
        RTC_LOG(LS_WARNING) << "cuDeviceGet failed during NVENC probe.";
        continue;
      }

      CUcontext cuCtx = nullptr;
#if CUDA_VERSION >= 13000
      cuRes = cuCtxCreate(&cuCtx, nullptr, 0, cuDevice);
#else
      cuRes = cuCtxCreate(&cuCtx, 0, cuDevice);
#endif
      if (cuRes != CUDA_SUCCESS || !cuCtx) {
        RTC_LOG(LS_WARNING) << "cuCtxCreate failed during NVENC probe.";
        continue;
      }

      NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS sessionParams = {
          NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER};
      sessionParams.device = cuCtx;
      sessionParams.deviceType = NV_ENC_DEVICE_TYPE_CUDA;
      sessionParams.apiVersion = NVENCAPI_VERSION;

      void* hEncoder = nullptr;
      NVENCSTATUS nvStatus =
          fnList.nvEncOpenEncodeSessionEx(&sessionParams, &hEncoder);

      if (nvStatus == NV_ENC_SUCCESS && hEncoder) {
        uint32_t count = 0;
        if (fnList.nvEncGetEncodeGUIDCount(hEncoder, &count) == NV_ENC_SUCCESS &&
            count > 0) {
          std::vector<GUID> codecs(count);
          uint32_t written = 0;
          if (fnList.nvEncGetEncodeGUIDs(hEncoder, codecs.data(), count, &written) ==
                  NV_ENC_SUCCESS &&
              written <= codecs.size()) {
            supported = std::any_of(codecs.begin(), codecs.begin() + written,
                                    [](const GUID& codec) {
                                      return std::memcmp(&codec, &NV_ENC_CODEC_H264_GUID,
                                                         sizeof(GUID)) == 0;
                                    });
          }
        }
        fnList.nvEncDestroyEncoder(hEncoder);
        if (!supported) {
          RTC_LOG(LS_WARNING) << "NVENC session did not report H.264 encoding.";
        }
      } else {
        char deviceName[80] = {};
        cuDeviceGetName(deviceName, sizeof(deviceName), cuDevice);
        RTC_LOG(LS_WARNING) << "NVENC not available on GPU \"" << deviceName
                            << "\" (status=" << nvStatus
                            << "). This GPU likely lacks encode hardware.";
      }

      cuCtxDestroy(cuCtx);
      if (supported) {
#if defined(_WIN32)
        selected_ordinal = ordinal;
        livekit_ffi::ReportAdapterLuid("DISCORD2_NVENC_ADAPTER_SELECTED", CudaAdapterLuid(cuDevice));
        RTC_LOG(LS_INFO) << "NVENC H.264 selected CUDA ordinal " << ordinal;
#endif
        break;
      }
    }
  } while (false);

#if defined(_WIN32)
  FreeLibrary(hModule);
#else
  dlclose(hModule);
#endif

  if (supported) {
    RTC_LOG(LS_INFO) << "NVIDIA NVENC hardware encoder is available.";
  }
  return supported;
}

std::unique_ptr<VideoEncoder> NvidiaVideoEncoderFactory::Create(
    const Environment& env,
    const SdpVideoFormat& format) {
  // Check if the requested format is supported.
  for (const auto& supported_format : supported_formats_) {
    if (format.IsSameCodec(supported_format)) {
      if (!cu_context_) {
#if defined(_WIN32)
        if (!IsSupported()) return nullptr;
        std::lock_guard<std::mutex> lock(encoder_mutex);
        auto* context = &encoder_context;
        if (!context->IsInitialized() && !context->Initialize(selected_ordinal)) {
#else
        auto* context = livekit_ffi::CudaContext::GetInstance();
        if (!context->Initialize()) {
#endif
          RTC_LOG(LS_ERROR) << "Failed to initialize CUDA context.";
          return nullptr;
        }
        cu_context_ = context;
      }

      if (format.name == "H264") {
        RTC_LOG(LS_INFO) << "Using NVIDIA HW encoder (NVENC) for H264";
        return std::make_unique<NvidiaH264EncoderImpl>(
            env, cu_context_->GetContext(), CU_MEMORYTYPE_DEVICE,
            NV_ENC_BUFFER_FORMAT_IYUV, format);
      }

      if (format.name == "H265" || format.name == "HEVC") {
        RTC_LOG(LS_INFO) << "Using NVIDIA HW encoder (NVENC) for H265/HEVC";
        return std::make_unique<NvidiaH265EncoderImpl>(
            env, cu_context_->GetContext(), CU_MEMORYTYPE_DEVICE,
            NV_ENC_BUFFER_FORMAT_IYUV, format);
      }
    }
  }
  return nullptr;
}
std::vector<SdpVideoFormat> NvidiaVideoEncoderFactory::GetSupportedFormats()
    const {
  return supported_formats_;
}

std::vector<SdpVideoFormat> NvidiaVideoEncoderFactory::GetImplementations()
    const {
  return supported_formats_;
}

}  // namespace webrtc
