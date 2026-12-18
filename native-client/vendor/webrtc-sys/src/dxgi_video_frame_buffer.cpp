#include "livekit/dxgi_video_frame_buffer.h"
#include "livekit/video_frame_buffer.h"
#include "api/make_ref_counted.h"
#include "api/video/i420_buffer.h"
#include "libyuv.h"
#include "rtc_base/logging.h"

namespace livekit_ffi {
webrtc::scoped_refptr<webrtc::I420BufferInterface> DxgiVideoFrameBuffer::ToI420() {
  std::lock_guard<std::mutex> lock(readback_mutex_);
  if (converted_) return converted_;
  auto result = webrtc::I420Buffer::Create(width(), height());
  D3D11_TEXTURE2D_DESC desc{};
  frame_->texture()->GetDesc(&desc);
  desc.Usage = D3D11_USAGE_STAGING;
  desc.BindFlags = 0;
  desc.MiscFlags = 0;
  desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
  ID3D11Texture2D* staging = nullptr;
  bool success = false;
  if (SUCCEEDED(frame_->device()->CreateTexture2D(&desc, nullptr, &staging))) {
    ID3D11DeviceContext* context = nullptr;
    frame_->device()->GetImmediateContext(&context);
    context->CopyResource(staging, frame_->texture());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (SUCCEEDED(context->Map(staging, 0, D3D11_MAP_READ, 0, &mapped))) {
      const auto* y = static_cast<const uint8_t*>(mapped.pData);
      if (y && mapped.RowPitch >= desc.Width) {
        success = libyuv::NV12ToI420(y, mapped.RowPitch, y + size_t(mapped.RowPitch) * height(),
            mapped.RowPitch, result->MutableDataY(), result->StrideY(),
            result->MutableDataU(), result->StrideU(), result->MutableDataV(),
            result->StrideV(), width(), height()) == 0;
      }
      context->Unmap(staging, 0);
    }
    context->Release();
    staging->Release();
  }
  if (!success) {
    RTC_LOG(LS_ERROR) << "DXGI fallback readback failed";
    frame_->DisableDirect();
    webrtc::I420Buffer::SetBlack(result.get());
  }
  converted_ = result;
  return converted_;
}

DxgiVideoFrameBuffer* DxgiVideoFrameBuffer::FromNative(webrtc::VideoFrameBuffer* buffer) {
  if (!buffer || buffer->type() != webrtc::VideoFrameBuffer::Type::kNative) return nullptr;
  return dynamic_cast<DxgiVideoFrameBuffer*>(buffer);
}

std::unique_ptr<VideoFrameBuffer> new_dxgi_video_buffer(const std::shared_ptr<DxgiFrame>& frame) {
  return std::make_unique<VideoFrameBuffer>(webrtc::make_ref_counted<DxgiVideoFrameBuffer>(frame));
}
}  // namespace livekit_ffi
