// Standalone Windows regression: actual NVENC, GPU NV12 textures and resizing.
#include "../src/nvidia/nvenc_d3d11.h"
#include "livekit/dxgi_frame.h"
#include <dxgi.h>
#include <fstream>
#include <iostream>
#include <memory>
#include <vector>

namespace {
template <class T> struct ReleaseCom {
  void operator()(T* ptr) const { if (ptr) ptr->Release(); }
};
template <class T> using ComOwner = std::unique_ptr<T, ReleaseCom<T>>;

ComOwner<ID3D11Device> CreateNvidiaDevice() {
  auto dxgi = LoadLibraryExW(L"dxgi.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  auto d3d = LoadLibraryExW(L"d3d11.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!dxgi || !d3d) return {};
  const auto create_factory = reinterpret_cast<decltype(&CreateDXGIFactory1)>(
      GetProcAddress(dxgi, "CreateDXGIFactory1"));
  const auto create_device = reinterpret_cast<decltype(&D3D11CreateDevice)>(
      GetProcAddress(d3d, "D3D11CreateDevice"));
  IDXGIFactory1* raw_factory = nullptr;
  if (!create_factory || !create_device ||
      FAILED(create_factory(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&raw_factory)))) return {};
  ComOwner<IDXGIFactory1> factory(raw_factory);
  for (UINT i = 0;; ++i) {
    IDXGIAdapter1* raw_adapter = nullptr;
    if (FAILED(factory->EnumAdapters1(i, &raw_adapter))) break;
    ComOwner<IDXGIAdapter1> adapter(raw_adapter);
    DXGI_ADAPTER_DESC1 desc{};
    if (FAILED(adapter->GetDesc1(&desc)) || desc.VendorId != 0x10de) continue;
    ID3D11Device* device = nullptr;
    if (SUCCEEDED(create_device(adapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr))) {
      std::wcout << L"D3D11 adapter: " << desc.Description << L'\n';
      return ComOwner<ID3D11Device>(device);
    }
  }
  return {};
}

ComOwner<ID3D11Texture2D> CreateSource(ID3D11Device* device, uint32_t w, uint32_t h, int phase) {
  // Only test-pattern initialization uses CPU bytes. The encoding path never
  // maps a texture or submits these bytes to NVENC from host memory.
  std::vector<uint8_t> pixels(w * h * 3 / 2, 128);
  for (uint32_t y = 0; y < h; ++y) {
    for (uint32_t x = 0; x < w; ++x) pixels[y * w + x] = 16 + ((x + y + phase) % 220);
  }
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = w;
  desc.Height = h;
  desc.Format = DXGI_FORMAT_NV12;
  desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_RENDER_TARGET;
  D3D11_SUBRESOURCE_DATA initial{pixels.data(), w, 0};
  ID3D11Texture2D* raw = nullptr;
  if (FAILED(device->CreateTexture2D(&desc, &initial, &raw))) return {};
  return ComOwner<ID3D11Texture2D>(raw);
}

ComOwner<ID3D11Device> CreateDefaultDevice() {
  auto module = LoadLibraryExW(L"d3d11.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!module) return {};
  const auto create = reinterpret_cast<decltype(&D3D11CreateDevice)>(
      GetProcAddress(module, "D3D11CreateDevice"));
  ID3D11Device* device = nullptr;
  if (!create || FAILED(create(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
      D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr))) return {};
  return ComOwner<ID3D11Device>(device);
}

bool Encode(ID3D11Device* device, uint32_t w, uint32_t h, int count,
            livekit_ffi::DxgiFramePool& pool, ID3D11Texture2D* sources[2],
            std::ofstream* stream, ID3D11Texture2D* wrong_device = nullptr) {
  using namespace livekit_ffi;
  NvencD3D11 encoder(device, w, h);
  NV_ENC_CONFIG config = {NV_ENC_CONFIG_VER};
  NV_ENC_INITIALIZE_PARAMS params = {NV_ENC_INITIALIZE_PARAMS_VER};
  params.encodeConfig = &config;
  encoder.CreateDefaultEncoderParams(&params, NV_ENC_CODEC_H264_GUID,
      NV_ENC_PRESET_P4_GUID, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY);
  params.frameRateNum = 60;
  params.frameRateDen = 1;
  params.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
  config.profileGUID = NV_ENC_H264_PROFILE_BASELINE_GUID;
  config.frameIntervalP = 1;
  config.gopLength = NVENC_INFINITE_GOPLENGTH;
  config.encodeCodecConfig.h264Config.idrPeriod = NVENC_INFINITE_GOPLENGTH;
  config.rcParams.enableLookahead = 0;
  config.rcParams.lookaheadDepth = 0;
  config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CBR;
  config.rcParams.averageBitRate = config.rcParams.maxBitRate = 4000000;
  encoder.CreateEncoder(&params);
  if (wrong_device) {
    bool rejected = false;
    try {
      encoder.CopyTexture(wrong_device);
    } catch (const NVENCException& error) {
      rejected = error.getErrorCode() == NV_ENC_ERR_INVALID_PARAM;
    }
    if (!rejected) return false;
    std::cout << "Foreign D3D11 texture rejected before copying\n";
  }
  DxgiScaler scaler;
  size_t encoded = 0;
  for (int i = 0; i < count; ++i) {
    if (i == count / 2) {
      config.rcParams.averageBitRate = config.rcParams.maxBitRate = 2000000;
      NV_ENC_RECONFIGURE_PARAMS update = {NV_ENC_RECONFIGURE_PARAMS_VER};
      update.reInitEncodeParams = params;
      update.reInitEncodeParams.encodeConfig = &config;
      encoder.Reconfigure(&update);
    }
    int32_t status = 0;
    auto frame = pool.Copy(reinterpret_cast<size_t>(sources[i % 2]), status);
    if (!frame || status != S_OK) return false;
    frame = scaler.Scale(frame, w, h, status);
    if (!frame || status != S_OK) return false;
    encoder.CopyTexture(frame->texture());
    NV_ENC_PIC_PARAMS picture = {NV_ENC_PIC_PARAMS_VER};
    if (i == 0 || i == count / 2) {
      picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEINTRA | NV_ENC_PIC_FLAG_FORCEIDR |
          NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
    }
    std::vector<std::vector<uint8_t>> packets;
    encoder.EncodeFrame(packets, &picture);
    if (packets.size() != 1 || packets.front().empty()) return false;
    if (stream) stream->write(reinterpret_cast<const char*>(packets.front().data()), packets.front().size());
    ++encoded;
  }
  std::vector<std::vector<uint8_t>> tail;
  encoder.EndEncode(tail);
  encoder.DestroyEncoder();
  std::cout << "NVENC D3D11 " << w << "x" << h << " submitted=" << count
            << " encoded=" << encoded << " delayed=" << tail.size()
            << " async=" << params.enableEncodeAsync << '\n';
  return encoded == static_cast<size_t>(count) && tail.empty() && (!stream || stream->good());
}
}  // namespace

int main(int argc, char** argv) {
  auto device = CreateNvidiaDevice();
  if (!device) return 77;
  if (!livekit_ffi::NvencD3D11::IsNvidiaDevice(device.get())) return 1;
  auto first = CreateSource(device.get(), 1280, 720, 0);
  auto second = CreateSource(device.get(), 1280, 720, 50);
  if (!first || !second) return 77;
  auto other_device = CreateDefaultDevice();
  auto wrong_device = other_device ? CreateSource(other_device.get(), 1280, 720, 0)
                                   : ComOwner<ID3D11Texture2D>{};
  ID3D11Texture2D* sources[] = {first.get(), second.get()};
  livekit_ffi::DxgiFramePool pool;
  std::ofstream output;
  if (argc == 2) output.open(argv[1], std::ios::binary);
  try {
    if (!Encode(device.get(), 1280, 720, 120, pool, sources,
                 argc == 2 ? &output : nullptr, wrong_device.get())) return 2;
    if (!Encode(device.get(), 640, 360, 60, pool, sources, nullptr)) return 3;
  } catch (const NVENCException& e) {
    std::cerr << e.what() << '\n';
    return 4;
  }
  return 0;
}
