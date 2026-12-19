#include "livekit/dxgi_video_frame_buffer.h"
#include "api/video/i420_buffer.h"
#include "common_video/include/video_frame_buffer_pool.h"
#include "libyuv.h"
#include "rtc_base/logging.h"

namespace livekit_ffi {
namespace {
template <class T> struct ReleaseCom {
  void operator()(T* value) const { if (value) value->Release(); }
};
template <class T> using ComOwner = std::unique_ptr<T, ReleaseCom<T>>;
constexpr size_t kMaxCachedI420Buffers = 4;
}

// Access is serialized by DxgiReadbackCache::mutex. The cache belongs to a
// single device and texture size, and outlives the pool only while an old
// frame remains in flight.
class DxgiReadbackBuffers {
 public:
  ~DxgiReadbackBuffers() {
    RTC_LOG(LS_INFO) << "DXGI fallback readback totals: readbacks=" << readbacks_
                     << " staging_allocations=" << staging_allocations_
                     << " uncached_i420=" << uncached_i420_;
  }

  webrtc::scoped_refptr<webrtc::I420Buffer> AcquireI420(int width, int height) {
    auto buffer = cpu_pool_.CreateI420Buffer(width, height);
    if (buffer) return buffer;
    // All cached buffers may still be held by WebRTC. Preserve the frame
    // with a temporary allocation instead of blocking or overwriting pixels.
    ++uncached_i420_;
    return webrtc::I420Buffer::Create(width, height);
  }

  bool Read(const DxgiFrame& frame, webrtc::I420Buffer& result) {
    if (!staging_) {
      D3D11_TEXTURE2D_DESC desc{};
      frame.texture()->GetDesc(&desc);
      desc.Usage = D3D11_USAGE_STAGING;
      desc.BindFlags = 0;
      desc.MiscFlags = 0;
      desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      ID3D11Texture2D* texture = nullptr;
      const HRESULT status = frame.device()->CreateTexture2D(&desc, nullptr, &texture);
      staging_.reset(texture);
      if (FAILED(status) || !staging_) {
        ResetStaging();
        return false;
      }
      ID3D11DeviceContext* context = nullptr;
      frame.device()->GetImmediateContext(&context);
      context_.reset(context);
      if (!context_) {
        ResetStaging();
        return false;
      }
      ++staging_allocations_;
      RTC_LOG(LS_INFO) << "DXGI fallback staging allocated: "
                       << frame.width() << "x" << frame.height();
    }

    context_->CopyResource(staging_.get(), frame.texture());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped))) {
      ResetStaging();
      return false;
    }
    const auto* y = static_cast<const uint8_t*>(mapped.pData);
    const bool success = y && mapped.RowPitch >= frame.width() &&
        libyuv::NV12ToI420(y, mapped.RowPitch, y + size_t(mapped.RowPitch) * frame.height(),
            mapped.RowPitch, result.MutableDataY(), result.StrideY(),
            result.MutableDataU(), result.StrideU(), result.MutableDataV(), result.StrideV(),
            frame.width(), frame.height()) == 0;
    context_->Unmap(staging_.get(), 0);
    if (!success || FAILED(frame.device()->GetDeviceRemovedReason())) {
      ResetStaging();
      return false;
    }
    ++readbacks_;
    return true;
  }

 private:
  void ResetStaging() {
    staging_.reset();
    context_.reset();
  }

  ComOwner<ID3D11Texture2D> staging_;
  ComOwner<ID3D11DeviceContext> context_;
  webrtc::VideoFrameBufferPool cpu_pool_{false, kMaxCachedI420Buffers};
  uint64_t staging_allocations_ = 0;
  uint64_t readbacks_ = 0;
  uint64_t uncached_i420_ = 0;
};

webrtc::scoped_refptr<webrtc::I420BufferInterface> DxgiVideoFrameBuffer::ToI420() {
  std::lock_guard<std::mutex> lock(readback_mutex_);
  if (converted_) return converted_;
  auto& cache = *frame_->readback_cache();
  std::lock_guard<std::mutex> cache_lock(cache.mutex);
  if (!cache.buffers) cache.buffers = std::make_shared<DxgiReadbackBuffers>();
  auto result = cache.buffers->AcquireI420(width(), height());
  if (!cache.buffers->Read(*frame_, *result)) {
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
}  // namespace livekit_ffi
