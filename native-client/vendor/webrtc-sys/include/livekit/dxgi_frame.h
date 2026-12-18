#pragma once

#ifdef _WIN32
#include <d3d11.h>
#include <atomic>
#include <cstdint>
#include <memory>
#include <vector>

namespace livekit_ffi {

// Immutable NV12 surface while any consumer holds a shared_ptr. The pool may
// reuse it only after WebRTC and all asynchronous MFT samples release it.
class DxgiFrame {
 public:
  DxgiFrame(ID3D11Device* device, ID3D11Texture2D* texture, uint32_t width,
            uint32_t height, std::shared_ptr<std::atomic<bool>> enabled);
  ~DxgiFrame();
  DxgiFrame(const DxgiFrame&) = delete;
  DxgiFrame& operator=(const DxgiFrame&) = delete;
  ID3D11Device* device() const { return device_; }
  ID3D11Texture2D* texture() const { return texture_; }
  uint32_t width() const { return width_; }
  uint32_t height() const { return height_; }
  void DisableDirect() const { enabled_->store(false); }

 private:
  ID3D11Device* device_;
  ID3D11Texture2D* texture_;
  uint32_t width_, height_;
  std::shared_ptr<std::atomic<bool>> enabled_;
};

class DxgiFramePool {
 public:
  // S_FALSE means the bounded pool is busy; failed HRESULT means fall back.
  std::shared_ptr<DxgiFrame> Copy(size_t texture_address, int32_t& status);

 private:
  std::shared_ptr<std::atomic<bool>> enabled_ = std::make_shared<std::atomic<bool>>(true);
  std::vector<std::shared_ptr<DxgiFrame>> frames_;
};

std::unique_ptr<DxgiFramePool> new_dxgi_frame_pool();

// WebRTC's simulcast adapter may deliver the same native texture to each
// layer. Each encoder retains its own NV12 GPU scaler and bounded pool.
class DxgiScaler {
 public:
  DxgiScaler();
  ~DxgiScaler();
  std::shared_ptr<DxgiFrame> Scale(const std::shared_ptr<DxgiFrame>& source,
                                  uint32_t width, uint32_t height, int32_t& status);
 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
}  // namespace livekit_ffi
#endif
