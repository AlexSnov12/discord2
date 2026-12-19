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
  explicit DxgiReadbackBuffers(const char* label = "DXGI fallback") : label_(label) {}

  ~DxgiReadbackBuffers() {
    RTC_LOG(LS_INFO) << label_ << " readback totals: readbacks=" << readbacks_
                     << " staging_allocations=" << staging_allocations_
                     << " uncached_i420=" << uncached_i420_
                     << " packed_bytes=" << packed_bytes_;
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
    return ReadPixels(frame, [&](const uint8_t* y, int pitch) {
      return libyuv::NV12ToI420(y, pitch, y + size_t(pitch) * frame.height(),
          pitch, result.MutableDataY(), result.StrideY(), result.MutableDataU(),
          result.StrideU(), result.MutableDataV(), result.StrideV(), frame.width(), frame.height()) == 0;
    });
  }

  bool Read(const DxgiFrame& frame, webrtc::NV12Buffer& result) {
    return ReadPixels(frame, [&](const uint8_t* y, int pitch) {
      libyuv::CopyPlane(y, pitch, result.MutableDataY(), result.StrideY(), frame.width(), frame.height());
      libyuv::CopyPlane(y + size_t(pitch) * frame.height(), pitch, result.MutableDataUV(),
                        result.StrideUV(), frame.width(), frame.height() / 2);
      return true;
    });
  }

 private:
  template <class Copy> bool ReadPixels(const DxgiFrame& frame, Copy copy) {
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
      RTC_LOG(LS_INFO) << label_ << " staging allocated: "
                       << frame.width() << "x" << frame.height();
    }

    context_->CopyResource(staging_.get(), frame.texture());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &mapped))) {
      ResetStaging();
      return false;
    }
    const auto* y = static_cast<const uint8_t*>(mapped.pData);
    const bool success = y && mapped.RowPitch >= frame.width() && copy(y, mapped.RowPitch);
    context_->Unmap(staging_.get(), 0);
    if (!success || FAILED(frame.device()->GetDeviceRemovedReason())) {
      ResetStaging();
      return false;
    }
    ++readbacks_;
    packed_bytes_ += uint64_t(frame.width()) * frame.height() * 3 / 2;
    return true;
  }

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
  uint64_t packed_bytes_ = 0;
  const char* label_;
};

struct DxgiPreviewReader::Impl {
  ComOwner<ID3D11Device> device;
  uint32_t sw, sh, dw, dh;
  bool prefer_gpu;
  bool gpu_failed = false;
  bool read_failed = false;
  bool gpu_logged = false;
  std::unique_ptr<DxgiScaler> scaler;
  std::unique_ptr<DxgiReadbackBuffers> readback;

  Impl(const DxgiFrame& source, uint32_t width, uint32_t height, bool gpu)
      : sw(source.width()), sh(source.height()), dw(width), dh(height), prefer_gpu(gpu),
        readback(std::make_unique<DxgiReadbackBuffers>("DXGI preview")) {
    source.device()->AddRef();
    device.reset(source.device());
  }

  bool Matches(const DxgiFrame& source, uint32_t width, uint32_t height, bool gpu) const {
    return device.get() == source.device() && sw == source.width() && sh == source.height() &&
        dw == width && dh == height && prefer_gpu == gpu;
  }

  webrtc::scoped_refptr<webrtc::I420BufferInterface> ReadPixels(const DxgiFrame& frame) {
    auto buffer = readback->AcquireI420(frame.width(), frame.height());
    if (!readback->Read(frame, *buffer)) return nullptr;
    return buffer;
  }
};

DxgiPreviewReader::DxgiPreviewReader() = default;
DxgiPreviewReader::~DxgiPreviewReader() = default;

webrtc::scoped_refptr<webrtc::I420BufferInterface> DxgiPreviewReader::Read(
    const std::shared_ptr<DxgiFrame>& source, uint32_t width, uint32_t height, bool prefer_gpu) {
  if (!source || !width || !height || (width & 1) || (height & 1) ||
      width > source->width() || height > source->height()) return nullptr;
  if (!impl_ || !impl_->Matches(*source, width, height, prefer_gpu)) {
    impl_ = std::make_unique<Impl>(*source, width, height, prefer_gpu);
  }
  auto& state = *impl_;
  if (prefer_gpu && !state.gpu_failed && (width != state.sw || height != state.sh)) {
    if (!state.scaler) state.scaler = std::make_unique<DxgiScaler>();
    int32_t status = E_FAIL;
    auto scaled = state.scaler->Scale(source, width, height, status);
    if (!scaled && status == S_FALSE) return nullptr;  // Skip a busy optional preview.
    if (scaled) {
      if (auto pixels = state.ReadPixels(*scaled)) {
        if (!state.gpu_logged) {
          RTC_LOG(LS_INFO) << "DXGI preview GPU scaled " << state.sw << "x" << state.sh
                           << " to " << width << "x" << height;
          state.gpu_logged = true;
        }
        return pixels;
      }
    }
    // A failed thumbnail scaler/readback is local to this configuration.
    // Use the source dimensions with a fresh staging cache, never the
    // source's encoder cache, and never call DisableDirect on the source.
    RTC_LOG(LS_WARNING) << "DXGI preview GPU unavailable; using CPU preview readback";
    state.gpu_failed = true;
    state.scaler.reset();
    state.readback = std::make_unique<DxgiReadbackBuffers>("DXGI preview CPU");
  }
  auto result = state.ReadPixels(*source);
  if (!result && !state.read_failed) {
    RTC_LOG(LS_WARNING) << "DXGI preview readback unavailable; skipping preview frame";
  }
  state.read_failed = !result;
  return result;
}

webrtc::scoped_refptr<webrtc::I420BufferInterface> DxgiVideoFrameBuffer::ToI420() {
  std::lock_guard<std::mutex> lock(readback_mutex_);
  if (converted_) return converted_;
  if (nv12_) {
    converted_ = nv12_->ToI420();
    return converted_;
  }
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

webrtc::scoped_refptr<webrtc::NV12Buffer> DxgiVideoFrameBuffer::ReadNV12() {
  std::lock_guard<std::mutex> lock(readback_mutex_);
  if (nv12_) return nv12_;
  auto& cache = *frame_->readback_cache();
  std::lock_guard<std::mutex> cache_lock(cache.mutex);
  if (!cache.buffers) cache.buffers = std::make_shared<DxgiReadbackBuffers>();
  auto buffer = webrtc::NV12Buffer::Create(width(), height());
  if (!cache.buffers->Read(*frame_, *buffer)) return nullptr;
  nv12_ = buffer;
  return nv12_;
}

DxgiVideoFrameBuffer* DxgiVideoFrameBuffer::FromNative(webrtc::VideoFrameBuffer* buffer) {
  if (!buffer || buffer->type() != webrtc::VideoFrameBuffer::Type::kNative) return nullptr;
  return dynamic_cast<DxgiVideoFrameBuffer*>(buffer);
}
}  // namespace livekit_ffi
