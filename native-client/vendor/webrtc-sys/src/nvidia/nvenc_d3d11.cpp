#include "nvenc_d3d11.h"
#include <d3d11_4.h>
#include <dxgi.h>

#include "rtc_base/logging.h"

namespace livekit_ffi {
namespace {
ID3D11Device* ValidateDevice(ID3D11Device* device) {
  if (!NvencD3D11::IsNvidiaDevice(device)) {
    NVENC_THROW_ERROR("D3D11 NVENC requires an NVIDIA capture adapter", NV_ENC_ERR_INVALID_DEVICE);
  }
  return device;
}
}  // namespace

bool NvencD3D11::IsNvidiaDevice(ID3D11Device* device) {
  if (!device) return false;
  IDXGIDevice* raw_dxgi = nullptr;
  if (FAILED(device->QueryInterface(__uuidof(IDXGIDevice), reinterpret_cast<void**>(&raw_dxgi))))
    return false;
  ComOwner<IDXGIDevice> dxgi(raw_dxgi);
  IDXGIAdapter* raw_adapter = nullptr;
  if (FAILED(dxgi->GetAdapter(&raw_adapter))) return false;
  ComOwner<IDXGIAdapter> adapter(raw_adapter);
  DXGI_ADAPTER_DESC desc{};
  return SUCCEEDED(adapter->GetDesc(&desc)) && desc.VendorId == 0x10de;
}

NvencD3D11::NvencD3D11(ID3D11Device* device, uint32_t width, uint32_t height)
    : NvEncoder(NV_ENC_DEVICE_TYPE_DIRECTX, ValidateDevice(device), width, height,
                NV_ENC_BUFFER_FORMAT_NV12, 0, false) {
  device->AddRef();
  device_.reset(device);
  ID3D11DeviceContext* context = nullptr;
  device_->GetImmediateContext(&context);
  context_.reset(context);
  // WGC and the encoder may submit GPU commands from different threads.
  ID3D11Multithread* raw_protection = nullptr;
  if (!context_ || FAILED(context_->QueryInterface(__uuidof(ID3D11Multithread),
          reinterpret_cast<void**>(&raw_protection)))) {
    NVENC_THROW_ERROR("Cannot protect the D3D11 immediate context", NV_ENC_ERR_INVALID_DEVICE);
  }
  ComOwner<ID3D11Multithread> protection(raw_protection);
  protection->SetMultithreadProtected(TRUE);
}

NvencD3D11::~NvencD3D11() {
  if (!DestroyEncoder()) {
    RTC_LOG(LS_ERROR) << "NVENC teardown: D3D11 encoder destroyed with its session still open";
  }
}

bool NvencD3D11::DestroyEncoder() {
  if (!NvEncoder::DestroyEncoder()) return false;
  // Also retain the COM references if the driver rejected unregistering an
  // in-flight slot. The session has been destroyed before releasing textures.
  textures_.clear();
  return true;
}

void NvencD3D11::AllocateInputBuffers(int32_t count) {
  if (!IsHWEncoderInitialized() || count <= 0 || (GetMaxEncodeWidth() & 1) || (GetMaxEncodeHeight() & 1)) {
    NVENC_THROW_ERROR("Invalid NV12 input slot configuration", NV_ENC_ERR_INVALID_PARAM);
  }
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = GetMaxEncodeWidth();
  desc.Height = GetMaxEncodeHeight();
  desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
  desc.Format = DXGI_FORMAT_NV12;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_RENDER_TARGET;
  // Preserve ownership even if allocating or registering a later slot fails.
  textures_.reserve(count);
  m_vRegisteredResources.reserve(count);
  m_vInputFrames.reserve(count);
  std::vector<void*> inputs;
  inputs.reserve(count);
  for (int32_t i = 0; i < count; ++i) {
    ID3D11Texture2D* raw = nullptr;
    const HRESULT hr = device_->CreateTexture2D(&desc, nullptr, &raw);
    ComOwner<ID3D11Texture2D> texture(raw);
    if (FAILED(hr) || !texture) {
      NVENC_THROW_ERROR("Cannot allocate a D3D11 NV12 encoder texture", NV_ENC_ERR_OUT_OF_MEMORY);
    }
    inputs.push_back(texture.get());
    textures_.push_back(std::move(texture));
  }
  // DXGI resources have a driver-defined pitch. NVENC requires pitch=0 here.
  RegisterInputResources(inputs, NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX,
      desc.Width, desc.Height, 0, NV_ENC_BUFFER_FORMAT_NV12);
}

void NvencD3D11::ReleaseInputBuffers() {
  if (m_hEncoder) UnregisterInputResources();
  m_vInputFrames.clear();
}

void NvencD3D11::CopyTexture(ID3D11Texture2D* source) {
  if (!source || !IsHWEncoderInitialized() || !GetEncoderBufferCount()) {
    NVENC_THROW_ERROR("D3D11 NVENC input is not initialized", NV_ENC_ERR_ENCODER_NOT_INITIALIZED);
  }
  ID3D11Device* raw_device = nullptr;
  source->GetDevice(&raw_device);
  ComOwner<ID3D11Device> source_device(raw_device);
  D3D11_TEXTURE2D_DESC desc{};
  source->GetDesc(&desc);
  if (source_device.get() != device_.get() || desc.Format != DXGI_FORMAT_NV12 ||
      desc.Width != GetEncodeWidth() || desc.Height != GetEncodeHeight() ||
      desc.MipLevels != 1 || desc.ArraySize != 1 || desc.SampleDesc.Count != 1) {
    NVENC_THROW_ERROR("NVENC input texture does not match its D3D11 session", NV_ENC_ERR_INVALID_PARAM);
  }
  auto* target = static_cast<ID3D11Texture2D*>(GetNextInputFrame()->inputPtr);
  D3D11_TEXTURE2D_DESC target_desc{};
  target->GetDesc(&target_desc);
  if (desc.Width != target_desc.Width || desc.Height != target_desc.Height) {
    NVENC_THROW_ERROR("NVENC input slot dimensions have changed", NV_ENC_ERR_INVALID_PARAM);
  }
  context_->CopyResource(target, source);
  if (FAILED(device_->GetDeviceRemovedReason())) {
    NVENC_THROW_ERROR("D3D11 device removed during NVENC copy", NV_ENC_ERR_DEVICE_NOT_EXIST);
  }
}
}  // namespace livekit_ffi
