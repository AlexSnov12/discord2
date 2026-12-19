#pragma once
#ifdef _WIN32
#include "livekit/dxgi_frame.h"
#include "api/video/video_frame_buffer.h"
#include "api/video/nv12_buffer.h"
#include <mutex>

namespace livekit_ffi {
class DxgiVideoFrameBuffer : public webrtc::VideoFrameBuffer {
 public:
  explicit DxgiVideoFrameBuffer(std::shared_ptr<DxgiFrame> frame) : frame_(std::move(frame)) {}
  Type type() const override { return Type::kNative; }
  int width() const override { return frame_->width(); }
  int height() const override { return frame_->height(); }
  webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override;
  // VAOn12 fallback preserves the packed chroma format from the GPU.
  webrtc::scoped_refptr<webrtc::NV12Buffer> ReadNV12();
  const std::shared_ptr<DxgiFrame>& frame() const { return frame_; }
  static DxgiVideoFrameBuffer* FromNative(webrtc::VideoFrameBuffer* buffer);

 private:
  std::shared_ptr<DxgiFrame> frame_;
  std::mutex readback_mutex_;
  webrtc::scoped_refptr<webrtc::I420BufferInterface> converted_;
  webrtc::scoped_refptr<webrtc::NV12Buffer> nv12_;
};

// Owned by one preview worker. Uses a separate scaler and staging/CPU cache
// so an optional thumbnail cannot disable the source frame's direct path.
class DxgiPreviewReader {
 public:
  DxgiPreviewReader();
  ~DxgiPreviewReader();
  webrtc::scoped_refptr<webrtc::I420BufferInterface> Read(
      const std::shared_ptr<DxgiFrame>& source, uint32_t width, uint32_t height,
      bool prefer_gpu);

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};
}  // namespace livekit_ffi
#endif
