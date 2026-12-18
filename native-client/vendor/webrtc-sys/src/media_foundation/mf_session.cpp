#include "mf_session.h"
#include "livekit/dxgi_frame.h"

#include <windows.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <codecapi.h>
#include <strmif.h>
#include <dxgi.h>

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <iostream>
#include <mutex>
#include <new>
#include <optional>
#include <sstream>
#include <utility>

namespace livekit_ffi {
namespace {

template <class T>
class ComPtr {
 public:
  explicit ComPtr(T* ptr = nullptr) : ptr_(ptr) {}
  ~ComPtr() { reset(); }
  ComPtr(ComPtr&& other) noexcept : ptr_(std::exchange(other.ptr_, nullptr)) {}
  ComPtr& operator=(ComPtr&& other) noexcept {
    if (this != &other) reset(std::exchange(other.ptr_, nullptr));
    return *this;
  }
  ComPtr(const ComPtr&) = delete;
  ComPtr& operator=(const ComPtr&) = delete;
  T* get() const { return ptr_; }
  T* operator->() const { return ptr_; }
  explicit operator bool() const { return ptr_ != nullptr; }
  void reset(T* ptr = nullptr) {
    if (ptr_) ptr_->Release();
    ptr_ = ptr;
  }
  T** Put() { reset(); return &ptr_; }
  void** PutVoid() { return reinterpret_cast<void**>(Put()); }
 private:
  T* ptr_;
};
class ComApartment {
 public:
  ComApartment() : hr_(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
  ~ComApartment() { if (SUCCEEDED(hr_)) CoUninitialize(); }
  bool valid() const { return SUCCEEDED(hr_) || hr_ == RPC_E_CHANGED_MODE; }
 private:
  HRESULT hr_;
};

// IMFTrackedSample calls this when the actual sample is released by the MFT.
// Keeping the pool lease here prevents texture reuse while encoding is pending.
class SurfaceLease final : public IMFAsyncCallback {
 public:
  explicit SurfaceLease(std::shared_ptr<DxgiFrame> frame) : frame_(std::move(frame)) {}
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override {
    if (!out) return E_POINTER;
    *out = nullptr;
    if (!IsEqualIID(iid, IID_IUnknown) && !IsEqualIID(iid, __uuidof(IMFAsyncCallback))) return E_NOINTERFACE;
    *out = static_cast<IMFAsyncCallback*>(this);
    AddRef();
    return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG refs = --refs_;
    if (!refs) delete this;
    return refs;
  }
  HRESULT STDMETHODCALLTYPE GetParameters(DWORD*, DWORD*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE Invoke(IMFAsyncResult*) override {
    frame_.reset();
    return S_OK;
  }
 private:
  std::atomic<ULONG> refs_{1};
  std::shared_ptr<DxgiFrame> frame_;
};

// Optional on Windows N without Media Feature Pack. Resolve only from the
// system directory and keep the DLL loaded for the lifetime of the process.
struct MfApi {
  HMODULE module = LoadLibraryExW(L"mfplat.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  template<class T>
  T Get(const char* name) const {
    return module ? reinterpret_cast<T>(GetProcAddress(module, name)) : nullptr;
  }
  decltype(&MFStartup) startup = Get<decltype(startup)>("MFStartup");
  decltype(&MFShutdown) shutdown = Get<decltype(shutdown)>("MFShutdown");
  decltype(&MFCreateAttributes) attributes = Get<decltype(attributes)>("MFCreateAttributes");
  decltype(&MFCreateMediaType) media_type = Get<decltype(media_type)>("MFCreateMediaType");
  decltype(&MFCreateSample) sample = Get<decltype(sample)>("MFCreateSample");
  decltype(&MFCreateAlignedMemoryBuffer) aligned_buffer =
      Get<decltype(aligned_buffer)>("MFCreateAlignedMemoryBuffer");
  decltype(&MFCreateDXGIDeviceManager) device_manager = Get<decltype(device_manager)>("MFCreateDXGIDeviceManager");
  decltype(&MFCreateDXGISurfaceBuffer) surface_buffer = Get<decltype(surface_buffer)>("MFCreateDXGISurfaceBuffer");
  using TrackedSample = HRESULT (WINAPI*)(IMFTrackedSample**);
  TrackedSample tracked_sample = Get<TrackedSample>("MFCreateTrackedSample");
  decltype(&MFTEnumEx) enumerate = Get<decltype(enumerate)>("MFTEnumEx");
  using Enum2 = HRESULT (WINAPI*)(GUID, UINT32, const MFT_REGISTER_TYPE_INFO*,
      const MFT_REGISTER_TYPE_INFO*, IMFAttributes*, IMFActivate***, UINT32*);
  Enum2 enumerate2 = Get<Enum2>("MFTEnum2");
  bool valid() const {
    return startup && shutdown && attributes && media_type && sample &&
           aligned_buffer && enumerate;
  }
};

const MfApi& Api() {
  static const MfApi api;
  return api;
}

bool Failed(HRESULT hr, const char* operation) {
  if (SUCCEEDED(hr)) return false;
  std::clog << "Media Foundation: " << operation << " failed (HRESULT 0x"
            << std::hex << static_cast<uint32_t>(hr) << std::dec << ")\n";
  return true;
}

// MFT_ENUM_ADAPTER_LUID, available with MFTEnum2 on newer Windows 10 SDKs.
constexpr GUID kAdapterLuid = {0x1d39518c, 0xe220, 0x4da8,
    {0xa0, 0x7f, 0xba, 0x17, 0x25, 0x52, 0xd6, 0xb1}};

struct ProbedMft {
  std::optional<LUID> adapter;
  std::string name;
};
std::mutex probe_mutex;
std::optional<ProbedMft> preferred_mft;

std::vector<LUID> CandidateAdapters() {
  // Same adapter preference and override as vaon12 (set by gpu.rs).
  const char* name = "DISCORD2_VAAPI_ADAPTER_LUIDS";
  const DWORD length = GetEnvironmentVariableA(name, nullptr, 0);
  if (!length) return {};
  std::string value(length, '\0');
  DWORD read = GetEnvironmentVariableA(name, value.data(), length);
  if (!read || read >= length) return {};
  value.resize(read);
  std::istringstream stream(value);
  std::vector<LUID> out;
  std::string item;
  while (std::getline(stream, item, ',')) {
    if (item.size() != 17 || item[8] != ':') continue;
    char* end = nullptr;
    const auto high = std::strtoul(item.c_str(), &end, 16);
    if (end != item.c_str() + 8) continue;
    const auto low = std::strtoul(item.c_str() + 9, &end, 16);
    if (end != item.c_str() + 17) continue;
    out.push_back(LUID{static_cast<DWORD>(low), static_cast<LONG>(high)});
  }
  return out;
}

std::vector<ComPtr<IMFActivate>> Enumerate(const LUID* luid) {
  const auto& api = Api();
  const MFT_REGISTER_TYPE_INFO output{MFMediaType_Video, MFVideoFormat_H264};
  const UINT32 flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER;
  IMFActivate** raw = nullptr;
  UINT32 count = 0;
  HRESULT hr;
  if (luid) {
    ComPtr<IMFAttributes> attributes;
    if (!api.enumerate2 || FAILED(api.attributes(attributes.Put(), 1)) ||
        FAILED(attributes->SetBlob(kAdapterLuid,
            reinterpret_cast<const UINT8*>(luid), sizeof(*luid)))) return {};
    hr = api.enumerate2(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &output,
                        attributes.get(), &raw, &count);
  } else {
    hr = api.enumerate(MFT_CATEGORY_VIDEO_ENCODER, flags, nullptr, &output,
                       &raw, &count);
  }
  std::vector<ComPtr<IMFActivate>> result;
  if (raw) {
    for (UINT32 i = 0; i < count; ++i) {
      ComPtr<IMFActivate> entry(raw[i]);
      if (SUCCEEDED(hr) && entry) result.push_back(std::move(entry));
    }
    CoTaskMemFree(raw);
  }
  return result;
}

std::string FriendlyName(IMFActivate* activation) {
  WCHAR* raw = nullptr;
  UINT32 length = 0;
  if (FAILED(activation->GetAllocatedString(MFT_FRIENDLY_NAME_Attribute,
                                           &raw, &length))) return "hardware MFT";
  int bytes = WideCharToMultiByte(CP_UTF8, 0, raw, length, nullptr, 0, nullptr, nullptr);
  std::string name(bytes, '\0');
  if (bytes) WideCharToMultiByte(CP_UTF8, 0, raw, length, name.data(), bytes, nullptr, nullptr);
  CoTaskMemFree(raw);
  return name.empty() ? "hardware MFT" : name;
}

HRESULT SetU32(ICodecAPI* codec, const GUID& id, uint32_t value) {
  VARIANT v{};
  v.vt = VT_UI4;
  v.ulVal = value;
  return codec->SetValue(&id, &v);
}
HRESULT SetBool(ICodecAPI* codec, const GUID& id, bool value) {
  VARIANT v{};
  v.vt = VT_BOOL;
  v.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
  return codec->SetValue(&id, &v);
}

bool ConfigureType(IMFMediaType* type, const GUID& format, uint32_t width,
                   uint32_t height, uint32_t fps) {
  return SUCCEEDED(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) &&
      SUCCEEDED(type->SetGUID(MF_MT_SUBTYPE, format)) &&
      SUCCEEDED(type->SetUINT64(MF_MT_FRAME_SIZE, (uint64_t(width) << 32) | height)) &&
      SUCCEEDED(type->SetUINT64(MF_MT_FRAME_RATE, (uint64_t(fps) << 32) | 1)) &&
      SUCCEEDED(type->SetUINT64(MF_MT_PIXEL_ASPECT_RATIO, (uint64_t(1) << 32) | 1)) &&
      SUCCEEDED(type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
}

using Clock = std::chrono::steady_clock;
constexpr size_t kMaxPending = 4;
constexpr auto kStallTimeout = std::chrono::milliseconds(500);
}  // namespace

struct MfSession::Impl {
  bool started = false;
  CO_MTA_USAGE_COOKIE mta_cookie = nullptr;
  bool streaming = false;
  bool first_input = true;
  ComPtr<IMFActivate> activation;
  ComPtr<IMFTransform> transform;
  ComPtr<IMFMediaEventGenerator> events;
  ComPtr<ICodecAPI> codec;
  ComPtr<ID3D11Device> dxgi_device;
  ComPtr<IMFDXGIDeviceManager> dxgi_manager;
  DWORD input_id = 0, output_id = 0;
  MFT_OUTPUT_STREAM_INFO output_info{};
  MFT_INPUT_STREAM_INFO input_info{};
  unsigned input_requests = 0;
  size_t pending = 0;
  Clock::time_point last_progress = Clock::now();
  std::vector<uint8_t> header;
  std::string name;
  std::optional<LUID> adapter;
  size_t frame_size = 0;
  uint32_t width = 0, height = 0, fps = 0, configured_bitrate = 0;

  ~Impl() {
    ComApartment apartment;
    CloseEncoder();
    if (started) Api().shutdown();
    if (mta_cookie) CoDecrementMTAUsage(mta_cookie);
  }

  void CloseEncoder() {
    if (transform && streaming) {
      transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, input_id);
      transform->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
      transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    }
    if (transform && dxgi_manager)
      transform->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
    events.reset();
    codec.reset();
    // Hardware MFTs implement IMFShutdown. Closing the activation also releases
    // the transform cached by IMFActivate.
    if (activation) activation->ShutdownObject();
    transform.reset();
    activation.reset();
    dxgi_manager.reset();
    dxgi_device.reset();
    streaming = false;
    first_input = true;
    input_requests = 0;
    pending = 0;
    header.clear();
  }

  void ReadHeader() {
    ComPtr<IMFMediaType> type;
    UINT32 size = 0;
    if (SUCCEEDED(transform->GetOutputCurrentType(output_id, type.Put())) &&
        SUCCEEDED(type->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &size)) &&
        size && size <= 65536) {
      std::vector<uint8_t> bytes(size);
      if (SUCCEEDED(type->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, bytes.data(), size, &size))) {
        bytes.resize(size);
        header = std::move(bytes);
      }
    }
  }

  bool Configure(ComPtr<IMFActivate> candidate, uint32_t width, uint32_t height,
                 uint32_t fps, uint32_t bitrate, ID3D11Device* device) {
    CloseEncoder();
    activation = std::move(candidate);
    name = FriendlyName(activation.get());
    if (Failed(activation->ActivateObject(__uuidof(IMFTransform), transform.PutVoid()), "ActivateObject"))
      return false;
    ComPtr<IMFAttributes> attrs;
    if (Failed(transform->GetAttributes(attrs.Put()), "GetAttributes") ||
        Failed(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE), "async unlock") ||
        Failed(transform->QueryInterface(__uuidof(IMFMediaEventGenerator), events.PutVoid()), "event generator") ||
        Failed(transform->QueryInterface(IID_ICodecAPI, codec.PutVoid()), "ICodecAPI"))
      return false;
    if (device) {
      const auto& api = Api();
      UINT32 aware = 0;
      UINT reset_token = 0;
      if (!api.device_manager || !api.surface_buffer || !api.tracked_sample ||
          FAILED(attrs->GetUINT32(MF_SA_D3D11_AWARE, &aware)) || !aware ||
          Failed(api.device_manager(&reset_token, dxgi_manager.Put()), "DXGI device manager") ||
          Failed(dxgi_manager->ResetDevice(device, reset_token), "DXGI ResetDevice") ||
          Failed(transform->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER,
              reinterpret_cast<ULONG_PTR>(dxgi_manager.get())), "set D3D manager")) return false;
      device->AddRef();
      dxgi_device.reset(device);
    }
    DWORD inputs = 0, outputs = 0;
    if (FAILED(transform->GetStreamCount(&inputs, &outputs)) || inputs != 1 || outputs != 1)
      return false;
    input_id = output_id = 0;
    HRESULT ids = transform->GetStreamIDs(1, &input_id, 1, &output_id);
    if (FAILED(ids) && ids != E_NOTIMPL) return false;

    // Set the options before type negotiation; unsupported optional properties
    // are harmless. Baseline and zero B frames keep the stream suitable for RTC.
    SetBool(codec.get(), CODECAPI_AVLowLatencyMode, true);
    SetU32(codec.get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
    SetU32(codec.get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    SetU32(codec.get(), CODECAPI_AVEncMPVGOPSize, fps * 2);
    ComPtr<IMFMediaType> output, input;
    const auto& api = Api();
    if (FAILED(api.media_type(output.Put())) ||
        !ConfigureType(output.get(), MFVideoFormat_H264, width, height, fps) ||
        FAILED(output->SetUINT32(MF_MT_AVG_BITRATE, bitrate)) ||
        FAILED(output->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base)) ||
        Failed(transform->SetOutputType(output_id, output.get(), 0), "H.264 output type") ||
        FAILED(api.media_type(input.Put())) ||
        !ConfigureType(input.get(), MFVideoFormat_NV12, width, height, fps) ||
        FAILED(input->SetUINT32(MF_MT_DEFAULT_STRIDE, width)) ||
        FAILED(input->SetUINT32(MF_MT_SAMPLE_SIZE, static_cast<uint32_t>(frame_size))) ||
        Failed(transform->SetInputType(input_id, input.get(), 0), "NV12 input type") ||
        FAILED(transform->GetInputStreamInfo(input_id, &input_info)) ||
        FAILED(transform->GetOutputStreamInfo(output_id, &output_info)))
      return false;
    ReadHeader();
    if (FAILED(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)))
      return false;
    streaming = true;
    if (FAILED(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)))
      return false;
    // Dynamic bitrate control is essential for LiveKit. Force key frames
    // immediately before ProcessInput, once the transform requests a frame.
    if (Failed(SetU32(codec.get(), CODECAPI_AVEncCommonMeanBitRate, bitrate), "initial bitrate"))
      return false;
    last_progress = Clock::now();
    return true;
  }

  bool ReadOutput(std::vector<MfEncodedFrame>& output) {
    MFT_OUTPUT_DATA_BUFFER data{};
    data.dwStreamID = output_id;
    ComPtr<IMFSample> sample;
    if (!(output_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES |
                                 MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES))) {
      ComPtr<IMFMediaBuffer> buffer;
      const auto& api = Api();
      if (FAILED(api.sample(sample.Put())) ||
          FAILED(api.aligned_buffer(std::max<DWORD>(output_info.cbSize, 1),
                 output_info.cbAlignment ? output_info.cbAlignment - 1 : 0,
                 buffer.Put())) || FAILED(sample->AddBuffer(buffer.get())))
        return false;
      data.pSample = sample.get();
    }
    DWORD status = 0;
    HRESULT hr = transform->ProcessOutput(0, 1, &data, &status);
    ComPtr<IMFCollection> event_collection(data.pEvents);
    if (data.pSample && data.pSample != sample.get()) sample.reset(data.pSample);
    if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
      ComPtr<IMFMediaType> type;
      GUID subtype{};
      if (FAILED(transform->GetOutputAvailableType(output_id, 0, type.Put())) ||
          FAILED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) ||
          !IsEqualGUID(subtype, MFVideoFormat_H264) ||
          FAILED(transform->SetOutputType(output_id, type.get(), 0)) ||
          FAILED(transform->GetOutputStreamInfo(output_id, &output_info))) return false;
      ReadHeader();
      // The asynchronous transform issues a new HaveOutput event after
      // renegotiation. Calling ProcessOutput again immediately can fail.
      return true;
    }
    if (Failed(hr, "ProcessOutput") || !sample || (data.dwStatus & MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE) ==
        MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE) return false;
    ComPtr<IMFMediaBuffer> buffer;
    LONGLONG timestamp;
    if (FAILED(sample->GetSampleTime(&timestamp)) ||
        FAILED(sample->ConvertToContiguousBuffer(buffer.Put()))) return false;
    BYTE* bytes = nullptr;
    DWORD length = 0;
    if (FAILED(buffer->Lock(&bytes, nullptr, &length))) return false;
    std::vector<uint8_t> packet;
    if (length) packet.assign(bytes, bytes + length);
    buffer->Unlock();
    if (packet.empty() || !pending) return false;
    --pending;
    last_progress = Clock::now();
    if (header.empty()) ReadHeader();
    output.push_back({timestamp, std::move(packet)});
    return true;
  }

  bool Pump(std::vector<MfEncodedFrame>& output) {
    // Limit work per call even if a faulty driver floods its event queue.
    for (unsigned i = 0; i < 64; ++i) {
      ComPtr<IMFMediaEvent> event;
      HRESULT hr = events->GetEvent(MF_EVENT_FLAG_NO_WAIT, event.Put());
      if (hr == MF_E_NO_EVENTS_AVAILABLE) return true;
      if (FAILED(hr)) return false;
      HRESULT result = E_FAIL;
      MediaEventType type;
      if (FAILED(event->GetStatus(&result)) || FAILED(result) ||
          FAILED(event->GetType(&type)) || type == MEError) return false;
      if (type == METransformNeedInput) ++input_requests;
      if (type == METransformHaveOutput && !ReadOutput(output)) return false;
    }
    return true;
  }
};

MfSession::MfSession() = default;
MfSession::~MfSession() = default;

bool MfSession::Open(uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate) {
  return OpenInternal(width, height, fps, bitrate, false);
}

bool MfSession::OpenDxgi(uint32_t width, uint32_t height, uint32_t fps,
                         uint32_t bitrate, ID3D11Device* device) {
  if (!device) return false;
  device->AddRef();
  ComPtr<ID3D11Device> keep_alive(device);
  return OpenInternal(width, height, fps, bitrate, false, device);
}

ID3D11Device* MfSession::DxgiDevice() const {
  return impl_ ? impl_->dxgi_device.get() : nullptr;
}

bool MfSession::OpenInternal(uint32_t width, uint32_t height, uint32_t fps,
                             uint32_t bitrate, bool verify_output, ID3D11Device* device) {
  impl_.reset();
  ComApartment apartment;
  const auto& api = Api();
  const uint64_t size = uint64_t(width) * height * 3 / 2;
  if (!apartment.valid() || !api.valid() || !width || !height || !fps ||
      !bitrate || (width & 1) || (height & 1) ||
      size > std::numeric_limits<DWORD>::max())
    return false;
  auto impl = std::make_unique<Impl>();
  if (Failed(CoIncrementMTAUsage(&impl->mta_cookie), "CoIncrementMTAUsage") ||
      Failed(api.startup(MF_VERSION, MFSTARTUP_FULL), "MFStartup")) return false;
  impl->started = true;
  impl->frame_size = static_cast<size_t>(size);
  impl->width = width;
  impl->height = height;
  impl->fps = fps;
  impl->configured_bitrate = bitrate;
  auto try_adapters = [&](const LUID* luid, const std::string* only_name = nullptr) {
    for (auto& candidate : Enumerate(luid)) {
      if (only_name && FriendlyName(candidate.get()) != *only_name) continue;
      if (!impl->Configure(std::move(candidate), width, height, fps, bitrate, device)) {
        std::clog << "Media Foundation: " << impl->name << " rejected the configuration\n";
        continue;
      }
      impl->adapter = luid ? std::optional<LUID>(*luid) : std::nullopt;
      if (!verify_output) return true;
      // Probe the very same session implementation and move it back for
      // cleanup or trying the next adapter. No synthetic frames enter a call.
      impl_ = std::move(impl);
      std::vector<uint8_t> frame(static_cast<size_t>(size), 128);
      std::vector<MfEncodedFrame> output;
      bool force_key = true;
      for (int i = 0; i < 3; ++i) {
        bool accepted = false;
        if (!Encode(frame, i * 333333LL, 333333, force_key,
                    accepted, output, 120)) break;
        if (accepted) force_key = false;
        if (!output.empty()) {
          impl = std::move(impl_);
          return true;
        }
      }
      impl = std::move(impl_);
      std::clog << "Media Foundation: " << impl->name
                << " produced no video in the hardware probe\n";
      impl->CloseEncoder();
    }
    return false;
  };
  if (device) {
    // A D3D11 texture is valid only on its own adapter. Do not fall through
    // to the general MFT list, which may select the other GPU in a laptop.
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<IDXGIAdapter> adapter;
    DXGI_ADAPTER_DESC desc{};
    if (FAILED(device->QueryInterface(__uuidof(IDXGIDevice), dxgi.PutVoid())) ||
        FAILED(dxgi->GetAdapter(adapter.Put())) || FAILED(adapter->GetDesc(&desc)) ||
        !try_adapters(&desc.AdapterLuid)) return false;
    impl_ = std::move(impl);
    return true;
  }
  // Prefer the MFT that actually produced video, not one that merely accepted
  // its input/output types. A second search allows for changed session limits,
  // resolutions or disconnected adapters.
  if (!verify_output) {
    std::optional<ProbedMft> preferred;
    {
      std::lock_guard<std::mutex> lock(probe_mutex);
      preferred = preferred_mft;
    }
    if (preferred &&
        try_adapters(preferred->adapter ? &*preferred->adapter : nullptr, &preferred->name)) {
      impl_ = std::move(impl);
      return true;
    }
  }
  for (const auto& luid : CandidateAdapters()) {
    if (try_adapters(&luid)) {
      impl_ = std::move(impl);
      return true;
    }
  }
  if (try_adapters(nullptr)) {
    impl_ = std::move(impl);
    return true;
  }
  return false;
}

bool MfSession::Probe() {
  MfSession session;
  // Confirm that the driver produces an output sample, in addition to
  // advertising H.264. Use the same input format as a real screen share.
  if (!session.OpenInternal(640, 360, 30, 1000000, true)) return false;
  {
    std::lock_guard<std::mutex> lock(probe_mutex);
    preferred_mft = ProbedMft{session.impl_->adapter, session.Name()};
  }
  std::clog << "Media Foundation H.264 hardware available: " << session.Name() << "\n";
  return true;
}

MfRateUpdate MfSession::SetBitrate(uint32_t bitrate) {
  ComApartment apartment;
  if (!apartment.valid() || !impl_ || !bitrate) return MfRateUpdate::Failed;
  // Some older hardware MFTs accept a live bitrate update but keep emitting
  // their original bitrate (observed on Intel HD 630). Reopen on substantial
  // changes relative to the configured rate, so small BWE fluctuations do
  // not constantly interrupt the stream.
  const auto configured = uint64_t(impl_->configured_bitrate);
  const auto requested = uint64_t(bitrate);
  const bool substantial = requested * 4 <= configured * 3 ||
                           requested * 2 >= configured * 3;
  if (!substantial &&
      SUCCEEDED(SetU32(impl_->codec.get(), CODECAPI_AVEncCommonMeanBitRate, bitrate)))
    return MfRateUpdate::Applied;
  const auto width = impl_->width;
  const auto height = impl_->height;
  const auto fps = impl_->fps;
  std::clog << "Media Foundation: reopening H.264 MFT for " << bitrate << " bps\n";
  if (auto* device = DxgiDevice()) {
    if (OpenDxgi(width, height, fps, bitrate, device)) return MfRateUpdate::Reopened;
    std::clog << "Media Foundation: DXGI reopen failed, falling back to system memory\n";
  }
  return Open(width, height, fps, bitrate) ? MfRateUpdate::Reopened : MfRateUpdate::Failed;
}

bool MfSession::Encode(const std::vector<uint8_t>& nv12, int64_t timestamp,
                       int64_t duration, bool key_frame, bool& accepted,
                       std::vector<MfEncodedFrame>& output, int wait_ms) {
  return EncodeInput(&nv12, {}, timestamp, duration, key_frame, accepted, output, wait_ms);
}

bool MfSession::EncodeDxgi(const std::shared_ptr<DxgiFrame>& frame, int64_t timestamp,
                           int64_t duration, bool key_frame, bool& accepted,
                           std::vector<MfEncodedFrame>& output, int wait_ms) {
  return EncodeInput(nullptr, frame, timestamp, duration, key_frame, accepted, output, wait_ms);
}

bool MfSession::EncodeInput(const std::vector<uint8_t>* nv12, const std::shared_ptr<DxgiFrame>& dxgi,
                           int64_t timestamp, int64_t duration, bool key_frame, bool& accepted,
                           std::vector<MfEncodedFrame>& output, int wait_ms) {
  ComApartment apartment;
  accepted = false;
  if (!apartment.valid() || !impl_) return false;
  auto& s = *impl_;
  if (dxgi) {
    if (dxgi->device() != s.dxgi_device.get() || dxgi->width() != s.width || dxgi->height() != s.height)
      return false;
  } else if (!nv12 || s.dxgi_device || nv12->size() != s.frame_size) return false;
  const auto deadline = Clock::now() + std::chrono::milliseconds(wait_ms);
  do {
    if (!s.Pump(output)) return false;
    if (s.input_requests && s.pending < kMaxPending) break;
    if (Clock::now() - s.last_progress > kStallTimeout) return false;
    if (Clock::now() >= deadline) return true;  // Drop a frame under backpressure.
    Sleep(1);
  } while (true);

  ComPtr<IMFSample> sample;
  ComPtr<IMFMediaBuffer> buffer;
  const auto& api = Api();
  if (dxgi) {
    ComPtr<IMFTrackedSample> tracked;
    if (Failed(api.tracked_sample(tracked.Put()), "tracked sample") ||
        Failed(tracked->QueryInterface(__uuidof(IMFSample), sample.PutVoid()), "tracked IMFSample") ||
        Failed(api.surface_buffer(__uuidof(ID3D11Texture2D), dxgi->texture(), 0, FALSE, buffer.Put()),
               "DXGI surface buffer")) return false;
    ComPtr<IMFAsyncCallback> lease(new (std::nothrow) SurfaceLease(dxgi));
    if (!lease || Failed(tracked->SetAllocator(lease.get(), nullptr), "track DXGI sample")) return false;
  } else {
    if (FAILED(api.sample(sample.Put())) ||
      FAILED(api.aligned_buffer(std::max<DWORD>(static_cast<DWORD>(nv12->size()), s.input_info.cbSize),
          s.input_info.cbAlignment ? s.input_info.cbAlignment - 1 : 0, buffer.Put())))
      return false;
    BYTE* bytes = nullptr;
    if (FAILED(buffer->Lock(&bytes, nullptr, nullptr))) return false;
    std::memcpy(bytes, nv12->data(), nv12->size());
    buffer->Unlock();
  }
  if (FAILED(buffer->SetCurrentLength(static_cast<DWORD>(s.frame_size))) ||
      FAILED(sample->AddBuffer(buffer.get())) ||
      FAILED(sample->SetSampleTime(timestamp)) || FAILED(sample->SetSampleDuration(duration)) ||
      (s.first_input && FAILED(sample->SetUINT32(MFSampleExtension_Discontinuity, TRUE))) ||
      (key_frame && Failed(SetU32(s.codec.get(), CODECAPI_AVEncVideoForceKeyFrame, 1), "force key frame")))
    return false;
  if (Failed(s.transform->ProcessInput(s.input_id, sample.get(), 0), "ProcessInput")) return false;
  s.first_input = false;
  --s.input_requests;
  if (!s.pending) s.last_progress = Clock::now();
  ++s.pending;
  accepted = true;
  do {
    if (!s.Pump(output)) return false;
    if (!s.pending || Clock::now() >= deadline) break;
    Sleep(1);
  } while (true);
  return Clock::now() - s.last_progress <= kStallTimeout;
}

const std::vector<uint8_t>& MfSession::SequenceHeader() const { return impl_->header; }
const std::string& MfSession::Name() const { return impl_->name; }
}  // namespace livekit_ffi
