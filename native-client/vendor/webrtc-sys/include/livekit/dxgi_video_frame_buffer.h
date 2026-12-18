#pragma once
#ifdef _WIN32
#include "livekit/dxgi_frame.h"
#include "api/video/video_frame_buffer.h"
#include <mutex>

namespace livekit_ffi {
class DxgiVideoFrameBuffer : public webrtc::VideoFrameBuffer {
 public:
  explicit DxgiVideoFrameBuffer(std::shared_ptr<DxgiFrame> frame) : frame_(std::move(frame)) {}
  Type type() const override { return Type::kNative; }
  int width() const override { return frame_->width(); }
  int height() const override { return frame_->height(); }
  webrtc::scoped_refptr<webrtc::I420BufferInterface> ToI420() override;
  const std::shared_ptr<DxgiFrame>& frame() const { return frame_; }
  static DxgiVideoFrameBuffer* FromNative(webrtc::VideoFrameBuffer* buffer);

 private:
  std::shared_ptr<DxgiFrame> frame_;
  std::mutex readback_mutex_;
  webrtc::scoped_refptr<webrtc::I420BufferInterface> converted_;
};
}  // namespace livekit_ffi
#endif
