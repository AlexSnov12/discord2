// Windows hardware regression for native-frame conversion and buffer reuse.
#include "livekit/dxgi_frame.h"
#include "livekit/dxgi_video_frame_buffer.h"
#include "api/make_ref_counted.h"
#include "api/video/i420_buffer.h"
#include <algorithm>
#include <cassert>
#include <cstdlib>
#include <iostream>
#include <thread>
#include <vector>
#include <wrl/client.h>

namespace {
using Microsoft::WRL::ComPtr;
using livekit_ffi::DxgiFrame;
using livekit_ffi::DxgiFramePool;
using livekit_ffi::DxgiVideoFrameBuffer;
using livekit_ffi::DxgiPreviewReader;
using CpuBuffer = webrtc::scoped_refptr<webrtc::I420BufferInterface>;

ComPtr<ID3D11Device> CreateDevice() {
  ComPtr<ID3D11Device> device;
  if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
      D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
      &device, nullptr, nullptr))) return {};
  return device;
}

ComPtr<ID3D11Texture2D> MakeSource(ID3D11Device* device, uint32_t width, uint32_t height,
                                   uint8_t luma) {
  std::vector<uint8_t> pixels(width * height * 3 / 2, luma);
  for (size_t i = size_t(width) * height; i < pixels.size(); i += 2) {
    pixels[i] = 80;
    pixels[i + 1] = 176;
  }
  D3D11_TEXTURE2D_DESC desc{};
  desc.Width = width;
  desc.Height = height;
  desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
  desc.Format = DXGI_FORMAT_NV12;
  desc.Usage = D3D11_USAGE_DEFAULT;
  desc.BindFlags = D3D11_BIND_RENDER_TARGET;
  D3D11_SUBRESOURCE_DATA initial{pixels.data(), width, 0};
  ComPtr<ID3D11Texture2D> texture;
  if (FAILED(device->CreateTexture2D(&desc, &initial, &texture))) return {};
  return texture;
}

std::shared_ptr<DxgiFrame> Copy(DxgiFramePool& pool, ID3D11Texture2D* source) {
  int32_t status = 0;
  auto frame = pool.Copy(reinterpret_cast<size_t>(source), status);
  assert(status == S_OK && frame);
  return frame;
}

void Check(const CpuBuffer& buffer, int width, int height, uint8_t luma, int tolerance = 0) {
  assert(buffer && buffer->width() == width && buffer->height() == height);
  for (int y = 0; y < height; ++y) {
    const auto* row = buffer->DataY() + y * buffer->StrideY();
    assert(std::all_of(row, row + width, [=](uint8_t value) { return std::abs(int(value) - luma) <= tolerance; }));
  }
  for (int y = 0; y < height / 2; ++y) {
    const auto* u = buffer->DataU() + y * buffer->StrideU();
    const auto* v = buffer->DataV() + y * buffer->StrideV();
    assert(std::all_of(u, u + width / 2, [=](uint8_t value) { return std::abs(int(value) - 80) <= tolerance; }));
    assert(std::all_of(v, v + width / 2, [=](uint8_t value) { return std::abs(int(value) - 176) <= tolerance; }));
  }
}
}  // namespace

int main() {
  const auto device = CreateDevice();
  if (!device) return 77;
  const auto dark = MakeSource(device.Get(), 640, 360, 32);
  const auto bright = MakeSource(device.Get(), 640, 360, 192);
  const auto small = MakeSource(device.Get(), 320, 180, 64);
  if (!dark || !bright || !small) return 77;

  std::vector<CpuBuffer> retained;
  CpuBuffer smaller_pixels;
  {
    DxgiFramePool pool;
    int32_t status = 0;
    auto first = pool.Copy(reinterpret_cast<size_t>(dark.Get()), status);
    if (!first) return 77;
    assert(!first->readback_cache()->buffers);  // GPU-only is still lazy.

    // A CPU preview must use its own staging/I420 resources. An optional
    // preview must never call the encoder's ToI420 or disable its direct path.
    DxgiPreviewReader preview;
    Check(preview.Read(first, 320, 180, false), 640, 360, 32);
    assert(!first->readback_cache()->buffers);
    assert(!preview.Read(first, 319, 180, true));  // NV12 requires even sizes.
    bool can_scale = false;
    {
      livekit_ffi::DxgiScaler capability;
      can_scale = bool(capability.Scale(first, 320, 180, status));
    }
    auto thumbnail = preview.Read(first, 320, 180, true);
    assert(thumbnail);
    if (can_scale) Check(thumbnail, 320, 180, 32, 2);
    else Check(thumbnail, 640, 360, 32);
    assert(!first->readback_cache()->buffers);
    auto bright_preview = Copy(pool, bright.Get());
    auto next_thumbnail = preview.Read(bright_preview, 320, 180, true);
    assert(next_thumbnail && next_thumbnail.get() != thumbnail.get());
    Check(next_thumbnail, thumbnail->width(), thumbnail->height(), 192, 2);
    Check(thumbnail, thumbnail->width(), thumbnail->height(), 32, 2);
    bright_preview.reset();
    assert(!first->readback_cache()->buffers);

    const uint8_t* first_allocation = nullptr;
    {
      auto native = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(first);
      auto pixels = native->ToI420();
      Check(pixels, 640, 360, 32);
      first_allocation = pixels->DataY();
      assert(native->ToI420().get() == pixels.get());
    }
    auto second = Copy(pool, bright.Get());
    assert(first->readback_cache() == second->readback_cache());
    {
      auto native = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(second);
      auto pixels = native->ToI420();
      assert(pixels->DataY() == first_allocation);
      Check(pixels, 640, 360, 192);
    }

    // Read two distinct surfaces concurrently through the shared staging texture.
    auto native_dark = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(first);
    auto native_bright = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(second);
    CpuBuffer dark_pixels, bright_pixels;
    std::thread a([&] { dark_pixels = native_dark->ToI420(); });
    std::thread b([&] { bright_pixels = native_bright->ToI420(); });
    a.join();
    b.join();
    Check(dark_pixels, 640, 360, 32);
    Check(bright_pixels, 640, 360, 192);

    // Retain more CPU outputs than the bounded cache can hold. Every pixel
    // must remain valid as GPU surfaces are released/recycled and overflow
    // allocations are made without blocking the capture.
    for (int i = 0; i < 8; ++i) {
      auto frame = Copy(pool, i % 2 ? bright.Get() : dark.Get());
      auto native = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(frame);
      auto pixels = native->ToI420();
      for (const auto& previous : retained) assert(previous.get() != pixels.get());
      retained.push_back(std::move(pixels));
    }

    auto resized = Copy(pool, small.Get());
    assert(resized->readback_cache() != first->readback_cache());
    auto resized_thumbnail = preview.Read(resized, 160, 90, true);
    assert(resized_thumbnail);
    Check(resized_thumbnail, resized_thumbnail->width(), resized_thumbnail->height(), 64, 2);
    assert(!resized->readback_cache()->buffers);
    auto resized_native = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(resized);
    smaller_pixels = resized_native->ToI420();
    Check(smaller_pixels, 320, 180, 64);
    auto late_read = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(first);
    Check(late_read->ToI420(), 640, 360, 32);

    // A different D3D11 device must also start a new cache, even at the same size.
    const auto other_device = CreateDevice();
    if (!other_device) return 77;
    const auto other_source = MakeSource(other_device.Get(), 320, 180, 100);
    if (!other_source) return 77;
    auto other = Copy(pool, other_source.Get());
    assert(other->readback_cache() != resized->readback_cache());
    Check(preview.Read(other, 160, 90, false), 320, 180, 100);
    assert(!other->readback_cache()->buffers);
    auto other_native = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(other);
    Check(other_native->ToI420(), 320, 180, 100);
    auto previous_device = webrtc::make_ref_counted<DxgiVideoFrameBuffer>(resized);
    Check(previous_device->ToI420(), 320, 180, 64);
  }
  for (size_t i = 0; i < retained.size(); ++i) {
    Check(retained[i], 640, 360, i % 2 ? 192 : 32);
  }
  Check(smaller_pixels, 320, 180, 64);
  std::cout << "DXGI readback reuse, concurrent reads and buffer lifetime passed\n";
  return 0;
}
