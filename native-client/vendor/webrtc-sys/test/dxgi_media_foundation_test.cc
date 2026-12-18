// Standalone Windows hardware regression test. See DISCORD2_PATCHES.md.
#include "livekit/dxgi_frame.h"
#include "../src/media_foundation/mf_session.h"
#include <cassert>
#include <iostream>
#include <vector>
#include <wrl/client.h>

int main() {
  using namespace livekit_ffi;
  using Microsoft::WRL::ComPtr;
  ComPtr<ID3D11Device> device;
  ComPtr<ID3D11DeviceContext> context;
  if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
      D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
      &device, nullptr, &context))) return 77;
  constexpr uint32_t width = 640, height = 360;
  std::vector<uint8_t> pixels(width * height * 3 / 2, 128);
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width; desc.Height = height;
  desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
  desc.Format = DXGI_FORMAT_NV12;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_RENDER_TARGET;
  D3D11_SUBRESOURCE_DATA initial{pixels.data(), width, 0};
  ComPtr<ID3D11Texture2D> source;
  if (FAILED(device->CreateTexture2D(&desc, &initial, &source))) return 77;

  DxgiFramePool pool;
  const auto address = reinterpret_cast<size_t>(source.Get());
  int32_t status = 0;
  std::vector<std::shared_ptr<DxgiFrame>> held;
  for (int i = 0; i < 16; ++i) {
    auto frame = pool.Copy(address, status);
    assert(frame && status == S_OK);
    held.push_back(std::move(frame));
  }
  auto* first = held.front()->texture();
  assert(!pool.Copy(address, status) && status == S_FALSE);
  held.front().reset();
  auto reused = pool.Copy(address, status);
  assert(reused && reused->texture() == first);
  held.clear();

  DxgiScaler scaler;
  auto smaller = scaler.Scale(reused, 320, 180, status);
  if (!smaller) return 77;
  assert(smaller->width() == 320 && smaller->height() == 180 && smaller->device() == device.Get());
  reused.reset();

  MfSession session;
  if (!session.OpenDxgi(width, height, 30, 1000000, device.Get())) return 77;
  std::vector<MfEncodedFrame> output;
  size_t accepted_count = 0;
  for (int i = 0; i < 60; ++i) {
    auto frame = pool.Copy(address, status);
    assert(frame && status == S_OK);
    bool accepted = false;
    if (!session.EncodeDxgi(frame, i * 333333LL, 333333,
                            accepted_count == 0, accepted, output, 120)) return 1;
    accepted_count += accepted;
  }
  // A functioning asynchronous encoder must accept and emit many frames;
  // obtaining a fresh lease each time also checks tracked-sample recycling.
  assert(accepted_count >= 50 && output.size() >= 48);
  std::cout << "DXGI accepted=" << accepted_count << " encoded=" << output.size() << '\n';
  return 0;
}
