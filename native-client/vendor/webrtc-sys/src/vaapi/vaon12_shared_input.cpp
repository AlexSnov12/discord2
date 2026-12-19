#include "vaon12_shared_input.h"

#include <d3d11_4.h>
#include <d3d12.h>
#include <dxgi1_4.h>
#include <wrl/client.h>

#include <cstdlib>
#include <cstring>
#include <cstdio>

namespace livekit_ffi {
namespace {
using Microsoft::WRL::ComPtr;

bool Check(HRESULT hr, const char* step, std::string& error) {
  if (SUCCEEDED(hr)) return true;
  char message[128];
  std::snprintf(message, sizeof(message), "%s (HRESULT 0x%08lx)", step,
                static_cast<unsigned long>(hr));
  error = message;
  return false;
}

struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value) CloseHandle(value); }
};
}  // namespace

bool Vaon12DirectEnabled() {
  const char* direct = std::getenv("DISCORD2_VAON12_DIRECT");
  const char* nv12 = std::getenv("DISCORD2_VAON12_NV12");
  const char* wgc_direct = std::getenv("DISCORD2_WGC_GPU_DIRECT");
  const char* conversion = std::getenv("DISCORD2_WGC_GPU_CONVERSION");
  return direct && std::strcmp(direct, "1") == 0 &&
      (!nv12 || std::strcmp(nv12, "0") != 0) &&
      (!wgc_direct || std::strcmp(wgc_direct, "0") != 0) &&
      (!conversion || std::strcmp(conversion, "0") != 0);
}

struct Vaon12SharedInput::Impl {
  VADisplay display = nullptr;
  VASurfaceID surface = VA_INVALID_SURFACE;
  LUID adapter{};
  unsigned width = 0, height = 0;
  ComPtr<ID3D12Device> device12;
  ComPtr<ID3D12Resource> resource;
  ComPtr<ID3D12Fence> fence12;
  Handle texture_handle, fence_handle, event;
  ComPtr<ID3D11Device> device11;
  ComPtr<ID3D11DeviceContext4> context;
  ComPtr<ID3D11Texture2D> texture;
  ComPtr<ID3D11Fence> fence11;
  ComPtr<ID3D11RenderTargetView1> luma, chroma;
  UINT64 fence_value = 0;

  ~Impl() {
    if (surface != VA_INVALID_SURFACE) vaDestroySurfaces(display, &surface, 1);
  }

  bool Bind(ID3D11Device* producer, std::string& error) {
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<IDXGIAdapter> producer_adapter;
    DXGI_ADAPTER_DESC desc{};
    if (!Check(producer->QueryInterface(IID_PPV_ARGS(&dxgi)), "producer IDXGIDevice", error) ||
        !Check(dxgi->GetAdapter(&producer_adapter), "producer GetAdapter", error) ||
        !Check(producer_adapter->GetDesc(&desc), "producer adapter description", error)) return false;
    if (desc.AdapterLuid.HighPart != adapter.HighPart || desc.AdapterLuid.LowPart != adapter.LowPart) {
      error = "capture and VAOn12 adapters differ";
      return false;
    }
    ComPtr<ID3D11Device5> device5;
    ComPtr<ID3D11DeviceContext> immediate;
    if (!Check(producer->QueryInterface(IID_PPV_ARGS(&device5)), "ID3D11Device5", error)) return false;
    producer->GetImmediateContext(&immediate);
    if (!immediate || !Check(immediate.As(&context), "ID3D11DeviceContext4", error) ||
        !Check(device5->OpenSharedResource1(texture_handle.value, IID_PPV_ARGS(&texture)), "OpenSharedResource1 NV12", error) ||
        !Check(device5->OpenSharedFence(fence_handle.value, IID_PPV_ARGS(&fence11)), "OpenSharedFence", error)) return false;
    D3D11_TEXTURE2D_DESC opened{};
    texture->GetDesc(&opened);
    if (opened.Format != DXGI_FORMAT_NV12 || opened.Width != width || opened.Height != height ||
        opened.Usage != D3D11_USAGE_DEFAULT || opened.CPUAccessFlags != 0) {
      error = "unexpected shared D3D11 texture description";
      return false;
    }
    // A new capture device can open the same NT resource. Any previous copy
    // and VA submission must already have completed before Bind is called.
    luma.Reset();
    chroma.Reset();
    device11 = producer;
    return true;
  }

  bool ClearPadding(std::string& error) {
    if (!luma || !chroma) {
      ComPtr<ID3D11Device3> device3;
      if (!Check(device11.As(&device3), "ID3D11Device3 for NV12 padding", error)) return false;
      D3D11_RENDER_TARGET_VIEW_DESC1 view{};
      view.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
      view.Format = DXGI_FORMAT_R8_UNORM;
      if (!Check(device3->CreateRenderTargetView1(texture.Get(), &view, &luma), "NV12 luma view", error)) return false;
      view.Format = DXGI_FORMAT_R8G8_UNORM;
      view.Texture2D.PlaneSlice = 1;
      if (!Check(device3->CreateRenderTargetView1(texture.Get(), &view, &chroma), "NV12 chroma view", error)) return false;
    }
    const float black[]{16.0f / 255, 0, 0, 1};
    const float neutral[]{128.0f / 255, 128.0f / 255, 0, 1};
    context->ClearRenderTargetView(luma.Get(), black);
    context->ClearRenderTargetView(chroma.Get(), neutral);
    return true;
  }
};

Vaon12SharedInput::Vaon12SharedInput() = default;
Vaon12SharedInput::~Vaon12SharedInput() = default;

bool Vaon12SharedInput::Open(VADisplay display, LUID adapter, unsigned width,
                            unsigned height, std::string& error) {
  if (impl_ || !display || !width || !height || (width & 1) || (height & 1)) {
    error = "invalid shared input configuration";
    return false;
  }
  auto state = std::make_unique<Impl>();
  state->display = display;
  state->adapter = adapter;
  state->width = width;
  state->height = height;
  ComPtr<IDXGIFactory4> factory;
  ComPtr<IDXGIAdapter1> dxgi_adapter;
  if (!Check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "DXGI factory", error) ||
      !Check(factory->EnumAdapterByLuid(adapter, IID_PPV_ARGS(&dxgi_adapter)), "VAOn12 adapter LUID", error) ||
      !Check(D3D12CreateDevice(dxgi_adapter.Get(), D3D_FEATURE_LEVEL_11_0,
                              IID_PPV_ARGS(&state->device12)), "D3D12CreateDevice", error)) return false;
  D3D12_HEAP_PROPERTIES heap{};
  heap.Type = D3D12_HEAP_TYPE_DEFAULT;
  heap.CreationNodeMask = heap.VisibleNodeMask = 1;
  D3D12_RESOURCE_DESC desc{};
  desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
  desc.Width = width;
  desc.Height = height;
  desc.DepthOrArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
  desc.Format = DXGI_FORMAT_NV12;
  desc.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
  desc.Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET | D3D12_RESOURCE_FLAG_ALLOW_SIMULTANEOUS_ACCESS;
  if (!Check(state->device12->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_SHARED, &desc,
        D3D12_RESOURCE_STATE_COMMON, nullptr, IID_PPV_ARGS(&state->resource)), "D3D12 shared NV12", error) ||
      !Check(state->device12->CreateSharedHandle(state->resource.Get(), nullptr, GENERIC_ALL, nullptr,
        &state->texture_handle.value), "D3D12 texture handle", error) ||
      !Check(state->device12->CreateFence(0, D3D12_FENCE_FLAG_SHARED, IID_PPV_ARGS(&state->fence12)), "D3D12 shared fence", error) ||
      !Check(state->device12->CreateSharedHandle(state->fence12.Get(), nullptr, GENERIC_ALL, nullptr,
        &state->fence_handle.value), "D3D12 fence handle", error)) return false;
  state->event.value = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  if (!state->event.value) {
    error = "CreateEventW";
    return false;
  }
  VASurfaceAttrib attrs[3]{};
  attrs[0].type = VASurfaceAttribPixelFormat;
  attrs[0].value.type = VAGenericValueTypeInteger;
  attrs[0].value.value.i = VA_FOURCC_NV12;
  attrs[1].type = VASurfaceAttribMemoryType;
  attrs[1].value.type = VAGenericValueTypeInteger;
  attrs[1].value.value.i = VA_SURFACE_ATTRIB_MEM_TYPE_NTHANDLE;
  attrs[2].type = VASurfaceAttribExternalBufferDescriptor;
  attrs[2].value.type = VAGenericValueTypePointer;
  attrs[2].value.value.p = &state->texture_handle.value;
  for (auto& attr : attrs) attr.flags = VA_SURFACE_ATTRIB_SETTABLE;
  const VAStatus status = vaCreateSurfaces(display, VA_RT_FORMAT_YUV420, width, height,
                                          &state->surface, 1, attrs, 3);
  if (status != VA_STATUS_SUCCESS) {
    state->surface = VA_INVALID_SURFACE;
    error = std::string("VAOn12 import NV12: ") + vaErrorStr(status);
    return false;
  }
  impl_ = std::move(state);
  return true;
}

bool Vaon12SharedInput::Copy(ID3D11Texture2D* source, std::string& error) {
  if (!impl_ || !source) { error = "missing shared input"; return false; }
  auto& state = *impl_;
  D3D11_TEXTURE2D_DESC desc{};
  source->GetDesc(&desc);
  if (desc.Format != DXGI_FORMAT_NV12 || desc.MipLevels != 1 || desc.ArraySize != 1 ||
      desc.SampleDesc.Count != 1 || !desc.Width || !desc.Height ||
      (desc.Width & 1) || (desc.Height & 1) || desc.Width > state.width || desc.Height > state.height) {
    error = "incompatible NV12 source dimensions or format";
    return false;
  }
  ComPtr<ID3D11Device> producer;
  source->GetDevice(&producer);
  if (producer.Get() != state.device11.Get() && !state.Bind(producer.Get(), error)) return false;
  if (desc.Width == state.width && desc.Height == state.height) {
    state.context->CopyResource(state.texture.Get(), source);
  } else {
    // VA H.264 uses macroblock-aligned surfaces; preserve the actual picture
    // and initialize only the extra area to black before copying both planes.
    if (!state.ClearPadding(error)) return false;
    const D3D11_BOX box{0, 0, 0, desc.Width, desc.Height, 1};
    state.context->CopySubresourceRegion(state.texture.Get(), 0, 0, 0, 0, source, 0, &box);
  }
  const UINT64 value = ++state.fence_value;
  if (!Check(state.context->Signal(state.fence11.Get(), value), "D3D11 Signal", error)) return false;
  state.context->Flush();
  if (!Check(state.fence12->SetEventOnCompletion(value, state.event.value), "D3D12 fence completion", error)) return false;
  if (WaitForSingleObject(state.event.value, 5000) != WAIT_OBJECT_0 ||
      state.fence12->GetCompletedValue() < value || state.fence12->GetCompletedValue() == UINT64_MAX) {
    error = "shared NV12 copy fence did not complete";
    return false;
  }
  return Check(producer->GetDeviceRemovedReason(), "D3D11 device state", error);
}

VASurfaceID Vaon12SharedInput::surface() const { return impl_ ? impl_->surface : VA_INVALID_SURFACE; }

}  // namespace livekit_ffi
