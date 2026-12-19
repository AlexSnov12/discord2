#include "h264_encoder_impl.h"

#include <algorithm>
#include <cstdlib>
#include <cstdio>
#include <limits>
#include <string>

#include "absl/strings/match.h"
#include "absl/types/optional.h"
#include "api/video/video_codec_constants.h"
#include "api/video_codecs/scalability_mode.h"
#include "common_video/libyuv/include/webrtc_libyuv.h"
#include "modules/video_coding/include/video_codec_interface.h"
#include "modules/video_coding/include/video_error_codes.h"
#include "modules/video_coding/svc/create_scalability_structure.h"
#include "modules/video_coding/utility/simulcast_rate_allocator.h"
#include "modules/video_coding/utility/simulcast_utility.h"
#include "rtc_base/checks.h"
#include "rtc_base/logging.h"
#include "rtc_base/time_utils.h"
#include "system_wrappers/include/metrics.h"
#include "third_party/libyuv/include/libyuv/convert.h"
#include "third_party/libyuv/include/libyuv/scale.h"

#include "../discord2_encoder_stats.h"
#include "gop_params.h"
#include "rate_control_params.h"
#ifdef _WIN32
#include "livekit/dxgi_video_frame_buffer.h"
#endif

#define VA_FOURCC_I420 0x30323449  // I420

namespace webrtc {

// Used by histograms. Values of entries should not be changed.
enum H264EncoderImplEvent {
  kH264EncoderEventInit = 0,
  kH264EncoderEventError = 1,
  kH264EncoderEventMax = 16,
};

VAAPIH264EncoderWrapper::VAAPIH264EncoderWrapper(const webrtc::Environment& env,
                                                 const SdpVideoFormat& format)
    : env_(env),
      encoder_(new livekit_ffi::VaapiH264EncoderWrapper()),
      packetization_mode_(
          H264EncoderSettings::Parse(format).packetization_mode),
      format_(format) {
  std::string hexString = format_.parameters.at("profile-level-id");
  std::optional<webrtc::H264ProfileLevelId> profile_level_id =
      webrtc::ParseH264ProfileLevelId(hexString.c_str());
  if (profile_level_id.has_value()) {
    profile_ = profile_level_id->profile;
    level_ = profile_level_id->level;
  }
}

VAProfile VAAPIH264EncoderWrapper::GetVAProfile() const {
  switch (profile_) {
    case H264Profile::kProfileConstrainedBaseline:
    case H264Profile::kProfileBaseline:
      return VAProfileH264ConstrainedBaseline;

    case H264Profile::kProfileMain:
      return VAProfileH264Main;

    case H264Profile::kProfileConstrainedHigh:
    case H264Profile::kProfileHigh:
      return VAProfileH264High;
  }
  return VAProfileNone;
}

VAAPIH264EncoderWrapper::~VAAPIH264EncoderWrapper() {
  Release();
}

void VAAPIH264EncoderWrapper::ReportInit() {
  if (has_reported_init_)
    return;
  RTC_HISTOGRAM_ENUMERATION("WebRTC.Video.H264EncoderImpl.Event",
                            kH264EncoderEventInit, kH264EncoderEventMax);
  has_reported_init_ = true;
}

void VAAPIH264EncoderWrapper::ReportError() {
  if (has_reported_error_)
    return;
  RTC_HISTOGRAM_ENUMERATION("WebRTC.Video.H264EncoderImpl.Event",
                            kH264EncoderEventError, kH264EncoderEventMax);
  has_reported_error_ = true;
}

int32_t VAAPIH264EncoderWrapper::InitEncode(
    const VideoCodec* inst,
    const VideoEncoder::Settings& settings) {
  if (!inst || inst->codecType != kVideoCodecH264) {
    ReportError();
    return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
  }
  if (inst->maxFramerate == 0) {
    ReportError();
    return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
  }
  if (inst->width < 1 || inst->height < 1) {
    ReportError();
    return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
  }

  int32_t release_ret = Release();
  if (release_ret != WEBRTC_VIDEO_CODEC_OK) {
    ReportError();
    return release_ret;
  }

  codec_ = *inst;

  // Code expects simulcastStream resolutions to be correct, make sure they are
  // filled even when there are no simulcast layers.
  if (codec_.numberOfSimulcastStreams == 0) {
    codec_.simulcastStream[0].width = codec_.width;
    codec_.simulcastStream[0].height = codec_.height;
  }

  // Initialize encoded image. Default buffer size: size of unencoded data.
  const size_t new_capacity =
      CalcBufferSize(VideoType::kI420, codec_.width, codec_.height);
  encoded_image_.SetEncodedData(EncodedImageBuffer::Create(new_capacity));
  encoded_image_._encodedWidth = codec_.width;
  encoded_image_._encodedHeight = codec_.height;
  encoded_image_.set_size(0);

  configuration_.sending = false;
  configuration_.frame_dropping_on = codec_.GetFrameDropEnabled();
  configuration_.key_frame_interval = codec_.H264()->keyFrameInterval;

  configuration_.width = codec_.width;
  configuration_.height = codec_.height;

  configuration_.max_frame_rate = codec_.maxFramerate;
  configuration_.target_bps = codec_.startBitrate * 1000;
  configuration_.max_bps = codec_.maxBitrate * 1000;

  if (!encoder_->IsInitialized()) {
    // Initialize encoder.
    // Discord 2 (patch 12): one IDR every 4096 frames instead of every 5 s;
    // receivers get IDRs through key frame requests (PLI). Not 0 (infinite):
    // see gop_params.h. DISCORD2_VAAPI_IDR_FRAMES=<n> overrides it.
    const int keyFrameInterval = livekit_ffi::gop::IdrPeriodFrames(
        std::getenv("DISCORD2_VAAPI_IDR_FRAMES"));
    auto va_profile = GetVAProfile();
    if (va_profile == VAProfileNone) {
      RTC_LOG(LS_ERROR) << "Unsupported H264 profile: "
                        << static_cast<int>(profile_);
      ReportError();
      return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    }
    // Discord 2: peak-constrained VBR with a QP floor instead of CBR with
    // min_qp 0 and filler data (rate_control_params.h, patch 11).
    // DISCORD2_VAAPI_RC=cbr and DISCORD2_VAAPI_MIN_QP=<0..51> override them.
    const bool screensharing = codec_.mode == VideoCodecMode::kScreensharing;
    const int rc_mode = livekit_ffi::rate_control::RequestedMode(
        std::getenv("DISCORD2_VAAPI_RC"));
    const uint32_t min_qp = livekit_ffi::rate_control::DefaultMinQp(
        screensharing, std::getenv("DISCORD2_VAAPI_MIN_QP"));
    bool enable_direct = false;
#ifdef _WIN32
    enable_direct = screensharing && livekit_ffi::Vaon12DirectEnabled();
#endif
    if (!encoder_->Initialize(codec_.width, codec_.height,
                              codec_.startBitrate * 1000, keyFrameInterval,
                              keyFrameInterval, 1, codec_.maxFramerate,
                              va_profile, rc_mode, static_cast<int>(min_qp), enable_direct)) {
      RTC_LOG(LS_ERROR) << "VAAPI H264 encoder initialization failed";
      ReportError();
      return WEBRTC_VIDEO_CODEC_ERROR;
    }
    RTC_LOG(LS_INFO) << "VAAPI H264 encoder " << codec_.width << "x"
                     << codec_.height << " rc_mode=" << encoder_->rc_mode()
                     << " min_qp=" << encoder_->min_qp()
                     << " max_qp=" << encoder_->max_qp()
                     << " screensharing=" << screensharing
                     << " start_kbps=" << codec_.startBitrate
                     << " max_kbps=" << codec_.maxBitrate
                     << " max_fps=" << codec_.maxFramerate
                     << " idr_period=" << keyFrameInterval
                     << " profile="
                     << (encoder_->profile() == VAProfileH264Main
                             ? "main"
                             : encoder_->profile() == VAProfileH264High
                                   ? "high"
                                   : "constrained-baseline")
                     << " cabac=" << encoder_->cabac()
                     << " sdp_profile=" << format_.parameters.at("profile-level-id");
    stats_slot_ = discord2::EncoderStatsRegister(codec_.width, codec_.height);
  }

  SimulcastRateAllocator init_allocator(env_, codec_);
  VideoBitrateAllocation allocation =
      init_allocator.Allocate(VideoBitrateAllocationParameters(
          DataRate::KilobitsPerSec(codec_.startBitrate), codec_.maxFramerate));
  SetRates(RateControlParameters(allocation, codec_.maxFramerate));
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t VAAPIH264EncoderWrapper::RegisterEncodeCompleteCallback(
    EncodedImageCallback* callback) {
  encoded_image_callback_ = callback;
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t VAAPIH264EncoderWrapper::Release() {
#ifdef _WIN32
  if (dxgi_frames_ || nv12_frames_ || i420_frames_) {
    RTC_LOG(LS_INFO) << "VAOn12 input totals: " << configuration_.width << "x"
                     << configuration_.height << " dxgi_frames=" << dxgi_frames_
                     << " nv12_frames=" << nv12_frames_
                     << " i420_frames=" << i420_frames_;
  }
  dxgi_scaler_.reset();
  dxgi_frames_ = 0;
  dxgi_disabled_ = false;
  nv12_frames_ = 0;
  i420_frames_ = 0;
#endif
  if (encoder_->IsInitialized()) {
    encoder_->Destroy();
  }
  discord2::EncoderStatsUnregister(stats_slot_);
  stats_slot_ = -1;
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t VAAPIH264EncoderWrapper::Encode(
    const VideoFrame& input_frame,
    const std::vector<VideoFrameType>* frame_types) {
  if (!encoder_ || !encoder_->IsInitialized()) {
    ReportError();
    return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
  }
  if (!encoded_image_callback_) {
    RTC_LOG(LS_WARNING)
        << "InitEncode() has been called, but a callback function "
           "has not been set with RegisterEncodeCompleteCallback()";
    ReportError();
    return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
  }

  // Discord 2: every frame WebRTC hands us (after its frame dropper).
  discord2::EncoderStatsFrameIn(stats_slot_);

  // Avoid any conversions for paused layers or frames WebRTC asked us to skip.
  if (!configuration_.sending) {
    return WEBRTC_VIDEO_CODEC_NO_OUTPUT;
  }
  const bool has_frame_type = frame_types && !frame_types->empty();
  if (has_frame_type && (*frame_types)[0] == VideoFrameType::kEmptyFrame) {
    return WEBRTC_VIDEO_CODEC_NO_OUTPUT;
  }
  bool send_key_frame = configuration_.key_frame_request ||
      (has_frame_type && (*frame_types)[0] == VideoFrameType::kVideoFrameKey);

  auto input = input_frame.video_frame_buffer();
  if (!input) return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
  std::vector<uint8_t> output;
  bool encoded = false;
#ifdef _WIN32
  if (auto* native = livekit_ffi::DxgiVideoFrameBuffer::FromNative(input.get())) {
    auto capture_surface = native->frame();
    if (!dxgi_disabled_ && encoder_->DirectAvailable()) {
      auto surface = capture_surface;
      if (native->width() != configuration_.width || native->height() != configuration_.height) {
        if (!dxgi_scaler_) dxgi_scaler_ = std::make_unique<livekit_ffi::DxgiScaler>();
        int32_t status = 0;
        surface = dxgi_scaler_->Scale(capture_surface, configuration_.width, configuration_.height, status);
        if (!surface && status == S_FALSE) return WEBRTC_VIDEO_CODEC_NO_OUTPUT;
      }
      if (surface) {
        bool restarted = false;
        encoded = encoder_->EncodeDxgi(surface->texture(), send_key_frame, output, restarted);
        if (restarted) {
          parameter_sets_.clear();
          send_key_frame = true;
        }
        if (!encoder_->IsInitialized()) {
          capture_surface->DisableDirect();
          discord2::EncoderStatsFrameFailed(stats_slot_);
          return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
        }
      }
    }
    if (encoded) {
      if (++dxgi_frames_ == 1) RTC_LOG(LS_INFO) << "VAOn12 direct GPU NV12 encoded "
          << configuration_.width << "x" << configuration_.height;
    } else {
      if (!dxgi_disabled_) RTC_LOG(LS_WARNING) << "VAOn12 direct unavailable; reverting to NV12 readback";
      dxgi_disabled_ = true;
      capture_surface->DisableDirect();
      dxgi_scaler_.reset();
      auto nv12 = native->ReadNV12();
      if (!nv12) {
        discord2::EncoderStatsFrameFailed(stats_slot_);
        // Capture has switched to its NV12 readback route. Drop this failed
        // texture so the next frame can use the existing VA memory encoder.
        if (send_key_frame) configuration_.key_frame_request = true;
        return WEBRTC_VIDEO_CODEC_NO_OUTPUT;
      }
      input = nv12;
    }
  }
#endif

  if (!encoded) {
#ifdef _WIN32
    // Normally the source/SimulcastEncoderAdapter already performs this
    // resize. NV12Buffer::Scale keeps the interleaved chroma format intact.
    if (input->width() != configuration_.width || input->height() != configuration_.height) {
      input = input->Scale(configuration_.width, configuration_.height);
      if (!input) return WEBRTC_VIDEO_CODEC_ENCODER_FAILURE;
    }
#endif
    if (input->width() != configuration_.width || input->height() != configuration_.height) {
      RTC_LOG(LS_ERROR) << "VAAPI input dimensions do not match the encoder configuration";
      return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    }
#ifdef _WIN32
    if (input->type() == VideoFrameBuffer::Type::kNV12) {
      const auto* nv12 = input->GetNV12();
      if (!nv12 || !nv12->DataY() || !nv12->DataUV() ||
          nv12->StrideY() < nv12->width() || nv12->StrideUV() < nv12->ChromaWidth() * 2) {
        RTC_LOG(LS_ERROR) << "Invalid VAOn12 NV12 input";
        return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
      }
      // VA surface upload already accepts NV12, including a padded UV pitch.
      // If the driver exposes a planar image, CopyToImage handles that layout.
      encoded = encoder_->Encode(VA_FOURCC_NV12, nv12->DataY(), nv12->StrideY(),
                                 nv12->DataUV(), nv12->StrideUV(), nullptr, 0,
                                 send_key_frame, output);
      if (encoded && !output.empty()) {
        ++nv12_frames_;
        if (nv12_frames_ == 1) {
          RTC_LOG(LS_INFO) << "VAOn12 NV12 input " << nv12->width() << "x" << nv12->height();
        }
      }
    } else
#endif
    {
      auto frame_buffer = input->ToI420();
      if (!frame_buffer || frame_buffer->width() != configuration_.width ||
          frame_buffer->height() != configuration_.height) {
        RTC_LOG(LS_ERROR) << "Failed to convert VAAPI input to I420";
        return WEBRTC_VIDEO_CODEC_ENCODER_FAILURE;
      }
      // Discord 2 (patch 13): pass the real strides (upstream assumed packed planes).
      encoded = encoder_->Encode(VA_FOURCC_I420, frame_buffer->DataY(), frame_buffer->StrideY(),
                                 frame_buffer->DataU(), frame_buffer->StrideU(),
                                 frame_buffer->DataV(), frame_buffer->StrideV(), send_key_frame, output);
#ifdef _WIN32
      if (encoded && !output.empty()) {
        ++i420_frames_;
        if (i420_frames_ == 1) {
          RTC_LOG(LS_INFO) << "VAOn12 I420 input " << frame_buffer->width() << "x" << frame_buffer->height();
        }
      }
#endif
    }
  }

  if (!encoded || output.empty()) {
    RTC_LOG(LS_ERROR) << "Failed to encode frame.";
    discord2::EncoderStatsFrameFailed(stats_slot_);
    return WEBRTC_VIDEO_CODEC_ERROR;
  }
  if (send_key_frame) {
    configuration_.key_frame_request = false;
  }

  // Discord 2 (patch 12): the real frame type. Upstream labelled the frame with
  // send_key_frame (key frame requested by WebRTC), so the GOP's own IDRs went
  // out as delta frames: no SPS/PPS added, keyframes=0 in the stats and WebRTC's
  // frame dropper charging a key-frame-sized burst to a delta frame.
  const bool is_idr = encoder_->last_frame_idr();

  // Discord 2: vaon12 writes SPS/PPS only before the first IDR; without them in
  // later key frames LiveKit never locks a subscriber onto the layer (black video).
  ::livekit_ffi::h264_ps::EnsureParameterSets(output, parameter_sets_, is_idr);

  // Discord 2 (diagnostics): DISCORD2_VAAPI_NAL_LOG=1 prints the NAL unit types of
  // every key frame and of the first frames to stderr (the sidecar log).
  {
    static const bool nal_log = std::getenv("DISCORD2_VAAPI_NAL_LOG") != nullptr;
    static int logged = 0;
    if (nal_log && (is_idr || logged < 6)) {
      logged++;
      std::string types;
      for (size_t i = 0; i + 3 < output.size(); i++) {
        if (output[i] == 0 && output[i + 1] == 0 &&
            (output[i + 2] == 1 || (output[i + 2] == 0 && output[i + 3] == 1))) {
          size_t h = output[i + 2] == 1 ? i + 3 : i + 4;
          if (h < output.size()) {
            types += std::to_string(output[h] & 0x1F) + " ";
          }
          i = h;
        }
      }
      fprintf(stderr, "VAAPI_NAL %dx%d key=%d requested=%d bytes=%zu nals=[%s]\n",
              configuration_.width, configuration_.height, is_idr ? 1 : 0,
              send_key_frame ? 1 : 0, output.size(), types.c_str());
      fflush(stderr);
    }
  }

  encoded_image_.SetEncodedData(
      EncodedImageBuffer::Create(output.data(), output.size()));

  h264_bitstream_parser_.ParseBitstream(encoded_image_);

  encoded_image_.qp_ = h264_bitstream_parser_.GetLastSliceQp().value_or(-1);

  encoded_image_._encodedWidth = configuration_.width;
  encoded_image_._encodedHeight = configuration_.height;
  encoded_image_.SetRtpTimestamp(input_frame.rtp_timestamp());
  encoded_image_.SetColorSpace(input_frame.color_space());
  encoded_image_._frameType =
      is_idr ? VideoFrameType::kVideoFrameKey : VideoFrameType::kVideoFrameDelta;
  CodecSpecificInfo codec_specific;
  codec_specific.codecType = kVideoCodecH264;
  codec_specific.codecSpecific.H264.packetization_mode = packetization_mode_;
  codec_specific.codecSpecific.H264.temporal_idx = kNoTemporalIdx;
  codec_specific.codecSpecific.H264.base_layer_sync = false;
  codec_specific.codecSpecific.H264.idr_frame = is_idr;
  encoded_image_callback_->OnEncodedImage(encoded_image_, &codec_specific);
  discord2::EncoderStatsFrameOut(stats_slot_, output.size(), encoded_image_.qp_);

  return WEBRTC_VIDEO_CODEC_OK;
}

VideoEncoder::EncoderInfo VAAPIH264EncoderWrapper::GetEncoderInfo() const {
  EncoderInfo info;
  info.supports_native_handle = false;
  info.implementation_name = "VAAPI H264 Encoder";
  info.scaling_settings = VideoEncoder::ScalingSettings::kOff;
  info.is_hardware_accelerated = true;
  // Discord 2: DISCORD2_VAAPI_TRUSTED_RC=1 tells WebRTC to trust the VAAPI CBR
  // rate controller and skip its own frame dropper (A/B testing; off by default).
  {
    const char* trusted = std::getenv("DISCORD2_VAAPI_TRUSTED_RC");
    info.has_trusted_rate_controller =
        trusted != nullptr && std::string(trusted) == "1";
  }
  info.supports_simulcast = false;
#ifdef _WIN32
  info.supports_native_handle = livekit_ffi::Vaon12DirectEnabled();
  info.preferred_pixel_formats = {VideoFrameBuffer::Type::kNV12, VideoFrameBuffer::Type::kI420};
#else
  info.preferred_pixel_formats = {VideoFrameBuffer::Type::kI420};
#endif
  return info;
}

void VAAPIH264EncoderWrapper::SetRates(
    const RateControlParameters& parameters) {
  if (!encoder_) {
    RTC_LOG(LS_WARNING) << "SetRates() while uninitialized.";
    return;
  }

  if (parameters.framerate_fps < 1.0) {
    RTC_LOG(LS_WARNING) << "Invalid frame rate: " << parameters.framerate_fps;
    return;
  }

  if (parameters.bitrate.get_sum_bps() == 0) {
    configuration_.SetStreamState(false);
    return;
  }

  codec_.maxFramerate = static_cast<uint32_t>(parameters.framerate_fps);

  configuration_.target_bps = parameters.bitrate.GetSpatialLayerSum(0);
  configuration_.max_frame_rate = parameters.framerate_fps;

  if (configuration_.target_bps) {
    configuration_.SetStreamState(true);
    // Update max_frame_rate/target_bitrate for vaapi encoder.
    encoder_->UpdateRates(configuration_.max_frame_rate,
                          configuration_.target_bps);
    discord2::EncoderStatsConfig(
        stats_slot_, configuration_.target_bps,
        static_cast<uint32_t>(configuration_.max_frame_rate),
        encoder_->rc_mode(), static_cast<uint32_t>(encoder_->min_qp()),
        static_cast<uint32_t>(encoder_->max_qp()));
  } else {
    configuration_.SetStreamState(false);
  }
}

void VAAPIH264EncoderWrapper::LayerConfig::SetStreamState(bool send_stream) {
  if (send_stream && !sending) {
    // Need a key frame if we have not sent this stream before.
    key_frame_request = true;
  }
  sending = send_stream;
}

}  // namespace webrtc
