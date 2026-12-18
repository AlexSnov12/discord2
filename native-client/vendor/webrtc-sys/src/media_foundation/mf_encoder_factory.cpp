#include "mf_encoder_factory.h"
#include "mf_session.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <utility>

#include "api/video/i420_buffer.h"
#include "api/video/video_codec_constants.h"
#include "api/video/video_frame.h"
#include "api/video_codecs/video_encoder.h"
#include "common_video/h264/h264_bitstream_parser.h"
#include "common_video/h264/h264_common.h"
#include "modules/video_coding/codecs/h264/include/h264.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "rtc_base/logging.h"
#include "third_party/libyuv/include/libyuv/convert_from.h"

namespace webrtc {
namespace {

class MediaFoundationEncoder final : public VideoEncoder {
 public:
  int32_t InitEncode(const VideoCodec* codec, const Settings&) override {
    Release();
    if (!codec || codec->codecType != kVideoCodecH264 || !codec->width ||
        !codec->height || !codec->maxFramerate || (codec->width & 1) ||
        (codec->height & 1)) return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    if (codec->numberOfSimulcastStreams > 1)
      return WEBRTC_VIDEO_CODEC_ERR_SIMULCAST_PARAMETERS_NOT_SUPPORTED;
    width_ = codec->width;
    height_ = codec->height;
    fps_ = codec->maxFramerate;
    applied_bitrate_ = std::max<uint32_t>(codec->startBitrate, 1) * 1000;
    session_ = std::make_unique<livekit_ffi::MfSession>();
    if (!session_->Open(width_, height_, fps_, applied_bitrate_)) {
      Release();
      return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
    }
    implementation_ = "Media Foundation H264 (" + session_->Name() + ")";
    RTC_LOG(LS_INFO) << implementation_ << " initialized: " << width_ << "x"
                     << height_ << " @ " << fps_ << "fps";
    nv12_.resize(static_cast<size_t>(width_) * height_ * 3 / 2);
    return WEBRTC_VIDEO_CODEC_OK;
  }

  int32_t RegisterEncodeCompleteCallback(EncodedImageCallback* callback) override {
    callback_ = callback;
    return WEBRTC_VIDEO_CODEC_OK;
  }

  int32_t Release() override {
    session_.reset();
    frames_.clear();
    sps_.clear();
    pps_.clear();
    nv12_.clear();
    next_timestamp_ = 0;
    sending_ = true;
    force_keyframe_ = true;
    rate_failed_ = false;
    return WEBRTC_VIDEO_CODEC_OK;
  }

  void SetRates(const RateControlParameters& params) override {
    if (!session_ || params.framerate_fps < 1 || !std::isfinite(params.framerate_fps)) return;
    fps_ = static_cast<uint32_t>(std::clamp(std::round(params.framerate_fps), 1.0, 1000.0));
    const auto bitrate = params.bitrate.GetSpatialLayerSum(0);
    if (!bitrate) {
      sending_ = false;
      // Don't deliver old frames after the stream resumes.
      frames_.clear();
      return;
    }
    if (!sending_) force_keyframe_ = true;
    sending_ = true;
    if (bitrate != applied_bitrate_) {
      const auto update = session_->SetBitrate(bitrate);
      rate_failed_ = update == livekit_ffi::MfRateUpdate::Failed;
      if (!rate_failed_) applied_bitrate_ = bitrate;
      if (update == livekit_ffi::MfRateUpdate::Reopened) {
        frames_.clear();
        sps_.clear();
        pps_.clear();
        force_keyframe_ = true;
        implementation_ = "Media Foundation H264 (" + session_->Name() + ")";
      }
    }
  }

  int32_t Encode(const VideoFrame& frame,
                 const std::vector<VideoFrameType>* types) override {
    if (!session_ || !callback_) return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
    if (rate_failed_) return Fail("bitrate update failed");
    if (!sending_ || (types && !types->empty() && (*types)[0] == VideoFrameType::kEmptyFrame))
      return WEBRTC_VIDEO_CODEC_NO_OUTPUT;
    if (types && !types->empty() && (*types)[0] == VideoFrameType::kVideoFrameKey)
      force_keyframe_ = true;

    auto buffer = frame.video_frame_buffer()->ToI420();
    if (!buffer || buffer->width() != width_ || buffer->height() != height_)
      return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    if (libyuv::I420ToNV12(buffer->DataY(), buffer->StrideY(), buffer->DataU(),
        buffer->StrideU(), buffer->DataV(), buffer->StrideV(),
        nv12_.data(), width_, nv12_.data() + static_cast<size_t>(width_) * height_,
        width_, width_, height_) != 0) return Fail("I420 to NV12 failed");

    // Asynchronous MFTs may return a previously submitted frame. Keep only
    // its metadata, keyed by MF's 100 ns timestamp, never by arrival order.
    const int64_t timestamp = next_timestamp_;
    const int64_t duration = std::max<int64_t>(1, 10000000LL / fps_);
    next_timestamp_ += duration;
    EncodedImage image;
    image._encodedWidth = width_;
    image._encodedHeight = height_;
    image.SetRtpTimestamp(frame.rtp_timestamp());
    image.SetSimulcastIndex(0);
    image.ntp_time_ms_ = frame.ntp_time_ms();
    image.capture_time_ms_ = frame.render_time_ms();
    image.rotation_ = frame.rotation();
    image.content_type_ = VideoContentType::UNSPECIFIED;
    image.timing_.flags = VideoSendTiming::kInvalid;
    image.SetColorSpace(frame.color_space());
    frames_.emplace(timestamp, std::move(image));

    std::vector<livekit_ffi::MfEncodedFrame> output;
    bool accepted = false;
    if (!session_->Encode(nv12_, timestamp, duration, force_keyframe_, accepted, output))
      return Fail("hardware MFT failed or stalled");
    if (accepted) force_keyframe_ = false;
    else frames_.erase(timestamp);
    for (auto& packet : output) {
      auto it = frames_.find(packet.timestamp);
      if (it == frames_.end()) continue;  // Paused stream, old output.
      EncodedImage encoded = std::move(it->second);
      frames_.erase(it);
      if (!Deliver(packet.bytes, encoded)) return Fail("invalid H.264 output");
    }
    if (frames_.size() > 4) return Fail("MFT output timestamps did not match input");
    return WEBRTC_VIDEO_CODEC_OK;
  }

  EncoderInfo GetEncoderInfo() const override {
    EncoderInfo info;
    info.implementation_name = implementation_;
    info.is_hardware_accelerated = true;
    info.supports_native_handle = false;
    info.supports_simulcast = false;
    info.scaling_settings = ScalingSettings::kOff;
    info.preferred_pixel_formats = {VideoFrameBuffer::Type::kI420};
    return info;
  }

 private:
  int32_t Fail(const char* reason) {
    RTC_LOG(LS_WARNING) << implementation_ << ": " << reason;
    Release();
    return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
  }

  void CacheParameterSets(const std::vector<uint8_t>& bytes) {
    for (const auto& nalu : H264::FindNaluIndices(MakeArrayView(bytes.data(), bytes.size()))) {
      if (!nalu.payload_size) continue;
      const auto type = H264::ParseNaluType(bytes[nalu.payload_start_offset]);
      auto* parameter = type == H264::kSps ? &sps_ : type == H264::kPps ? &pps_ : nullptr;
      if (parameter) {
        parameter->assign({0, 0, 0, 1});
        parameter->insert(parameter->end(), bytes.begin() + nalu.payload_start_offset,
                          bytes.begin() + nalu.payload_start_offset + nalu.payload_size);
      }
    }
  }

  bool Deliver(std::vector<uint8_t>& bytes, EncodedImage& image) {
    CacheParameterSets(session_->SequenceHeader());
    CacheParameterSets(bytes);
    bool idr = false, sps = false, pps = false, slice = false;
    for (const auto& nalu : H264::FindNaluIndices(MakeArrayView(bytes.data(), bytes.size()))) {
      if (!nalu.payload_size) continue;
      const auto type = H264::ParseNaluType(bytes[nalu.payload_start_offset]);
      idr |= type == H264::kIdr;
      sps |= type == H264::kSps;
      pps |= type == H264::kPps;
      slice |= type == H264::kSlice || type == H264::kIdr;
    }
    if (!slice) return false;
    if (idr && (!sps || !pps)) {
      if (sps_.empty() || pps_.empty()) return false;
      std::vector<uint8_t> complete;
      // Keep both parameter sets together before the access unit when either
      // was supplied separately by the MFT's output media type.
      complete.insert(complete.end(), sps_.begin(), sps_.end());
      complete.insert(complete.end(), pps_.begin(), pps_.end());
      complete.insert(complete.end(), bytes.begin(), bytes.end());
      bytes.swap(complete);
    }
    image._frameType = idr ? VideoFrameType::kVideoFrameKey : VideoFrameType::kVideoFrameDelta;
    image.SetEncodedData(EncodedImageBuffer::Create(bytes.data(), bytes.size()));
    image.set_size(bytes.size());
    parser_.ParseBitstream(image);
    image.qp_ = parser_.GetLastSliceQp().value_or(-1);
    CodecSpecificInfo info;
    info.codecType = kVideoCodecH264;
    info.codecSpecific.H264.packetization_mode = H264PacketizationMode::NonInterleaved;
    info.codecSpecific.H264.temporal_idx = kNoTemporalIdx;
    info.codecSpecific.H264.base_layer_sync = false;
    info.codecSpecific.H264.idr_frame = idr;
    return callback_->OnEncodedImage(image, &info).error == EncodedImageCallback::Result::OK;
  }

  std::unique_ptr<livekit_ffi::MfSession> session_;
  EncodedImageCallback* callback_ = nullptr;
  std::map<int64_t, EncodedImage> frames_;
  std::vector<uint8_t> nv12_, sps_, pps_;
  H264BitstreamParser parser_;
  std::string implementation_ = "Media Foundation H264";
  int width_ = 0, height_ = 0;
  uint32_t applied_bitrate_ = 0, fps_ = 30;
  int64_t next_timestamp_ = 0;
  bool sending_ = true, force_keyframe_ = true, rate_failed_ = false;
};
}  // namespace

bool MediaFoundationEncoderFactory::IsSupported() {
  return livekit_ffi::MfSession::Probe();
}

std::vector<SdpVideoFormat> MediaFoundationEncoderFactory::GetSupportedFormats() const {
  return {SdpVideoFormat("H264", {{"profile-level-id", "42e01f"},
      {"level-asymmetry-allowed", "1"}, {"packetization-mode", "1"}})};
}

std::unique_ptr<VideoEncoder> MediaFoundationEncoderFactory::Create(
    const Environment&, const SdpVideoFormat& format) {
  for (const auto& supported : GetSupportedFormats()) {
    if (supported.IsSameCodec(format)) return std::make_unique<MediaFoundationEncoder>();
  }
  return nullptr;
}
}  // namespace webrtc
