#include "h264_encoder_impl.h"
#ifdef _WIN32
#include "livekit/dxgi_video_frame_buffer.h"
#include "nvenc_d3d11.h"
#endif

#include <algorithm>
#include <limits>
#include <string>

#include "i420_buffer_cuda.h"
#include "absl/strings/match.h"
#include "absl/types/optional.h"
#include "api/video/video_codec_constants.h"
#include "api/video_codecs/scalability_mode.h"
#include <common_video/h264/h264_common.h>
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

namespace webrtc {

// Used by histograms. Values of entries should not be changed.
enum H264EncoderImplEvent {
  kH264EncoderEventInit = 0,
  kH264EncoderEventError = 1,
  kH264EncoderEventMax = 16,
};


NV_ENC_LEVEL H264LevelToNvEncLevel(webrtc::H264Level level) {
  switch (level) {
    case H264Level::kLevel1_b:
      return NV_ENC_LEVEL_H264_1b;
    case H264Level::kLevel1:
      return NV_ENC_LEVEL_H264_1;
    case H264Level::kLevel1_1:
      return NV_ENC_LEVEL_H264_11;
    case H264Level::kLevel1_2:
      return NV_ENC_LEVEL_H264_12;
    case H264Level::kLevel1_3:
      return NV_ENC_LEVEL_H264_13;
    case H264Level::kLevel2:
      return NV_ENC_LEVEL_H264_2;
    case H264Level::kLevel2_1:
      return NV_ENC_LEVEL_H264_21;
    case H264Level::kLevel2_2:
      return NV_ENC_LEVEL_H264_22;
    case H264Level::kLevel3:
      return NV_ENC_LEVEL_H264_3;
    case H264Level::kLevel3_1:
      return NV_ENC_LEVEL_H264_31;
    case H264Level::kLevel3_2:
      return NV_ENC_LEVEL_H264_32;
    case H264Level::kLevel4:
      return NV_ENC_LEVEL_H264_4;
    case H264Level::kLevel4_1:
      return NV_ENC_LEVEL_H264_41;
    case H264Level::kLevel4_2:
      return NV_ENC_LEVEL_H264_42;
    case H264Level::kLevel5:
      return NV_ENC_LEVEL_H264_5;
    case H264Level::kLevel5_1:
      return NV_ENC_LEVEL_H264_51;
    case H264Level::kLevel5_2:
      return NV_ENC_LEVEL_H264_52;
  }
  return NV_ENC_LEVEL_AUTOSELECT;  // Default value.
}


namespace {

// Discord 2 (patch 12): NVENC rate control from WebRTC's target. Used by
// InitEncode() and by SetRates() through NvEncoder::Reconfigure(); upstream set
// the bitrate once in InitEncode() and never changed it.
// CBR with a VBV of kVbvFrames frames: low latency, as upstream.
constexpr uint32_t kVbvFrames = 5;

void ApplyNvencRates(NV_ENC_INITIALIZE_PARAMS& init,
                     NV_ENC_CONFIG& config,
                     uint32_t target_bps,
                     uint32_t fps) {
  if (fps == 0) {
    fps = 30;
  }
  init.frameRateNum = fps;
  init.frameRateDen = 1;
  config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CBR;
  config.rcParams.averageBitRate = target_bps;
  config.rcParams.maxBitRate = target_bps;
  config.rcParams.vbvBufferSize = (target_bps / fps) * kVbvFrames;
  config.rcParams.vbvInitialDelay = config.rcParams.vbvBufferSize;
}

GUID NvencProfileGuid(H264Profile profile) {
  if (profile == H264Profile::kProfileMain) {
    return NV_ENC_H264_PROFILE_MAIN_GUID;
  }
  if (profile == H264Profile::kProfileConstrainedHigh) {
    return NV_ENC_H264_PROFILE_CONSTRAINED_HIGH_GUID;
  }
  if (profile == H264Profile::kProfileHigh) {
    return NV_ENC_H264_PROFILE_HIGH_GUID;
  }
  // (Constrained) Baseline, and anything else WebRTC may add later.
  return NV_ENC_H264_PROFILE_BASELINE_GUID;
}

uint32_t RoundFps(float fps) {
  return std::max<uint32_t>(1, static_cast<uint32_t>(fps + 0.5f));
}

}  // namespace

NvidiaH264EncoderImpl::NvidiaH264EncoderImpl(
    const webrtc::Environment& env,
    CUcontext context,
    CUmemorytype memory_type,
    NV_ENC_BUFFER_FORMAT nv_format,
    const SdpVideoFormat& format)
    : env_(env),
      encoder_(nullptr),
      cu_context_(context),
      cu_memory_type_(memory_type),
      cu_scaled_array_(nullptr),
      nv_format_(nv_format),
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

  // Discord 2 (patch 12): let NVENC choose the level from the real resolution
  // and frame rate. The SDP level (3.1 for 42e01f) is what the receiver offered
  // with level-asymmetry-allowed, and 3.1 does not cover 1080p60.
  nv_enc_level_ = NV_ENC_LEVEL_AUTOSELECT;
  // Discord 2 (patch 12): upstream never initialised nv_profile_guid_ (an
  // indeterminate GUID was passed to NVENC as the profile).
  nv_profile_guid_ = NvencProfileGuid(profile_);

  RTC_CHECK_NE(cu_memory_type_, CU_MEMORYTYPE_HOST);
}

NvidiaH264EncoderImpl::~NvidiaH264EncoderImpl() {
  Release();
}

void NvidiaH264EncoderImpl::ReportInit() {
  if (has_reported_init_)
    return;
  RTC_HISTOGRAM_ENUMERATION("WebRTC.Video.H264EncoderImpl.Event",
                            kH264EncoderEventInit, kH264EncoderEventMax);
  has_reported_init_ = true;
}

void NvidiaH264EncoderImpl::ReportError() {
  if (has_reported_error_)
    return;
  RTC_HISTOGRAM_ENUMERATION("WebRTC.Video.H264EncoderImpl.Event",
                            kH264EncoderEventError, kH264EncoderEventMax);
  has_reported_error_ = true;
}

int32_t NvidiaH264EncoderImpl::InitEncode(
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

  // At initialization the capture device is not known yet. Open the existing
  // CUDA path first; a native frame can replace it with a D3D11 session.
  if (!OpenSession()) {
#ifdef _WIN32
    return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
#else
    return WEBRTC_VIDEO_CODEC_ERROR;
#endif
  }

  RTC_LOG(LS_INFO) << "NVIDIA H264 NVENC initialized: "
                   << codec_.width << "x" << codec_.height
                   << " @ " << codec_.maxFramerate << "fps, target_bps="
                   << configuration_.target_bps;

  SimulcastRateAllocator init_allocator(env_, codec_);
  VideoBitrateAllocation allocation =
      init_allocator.Allocate(VideoBitrateAllocationParameters(
          DataRate::KilobitsPerSec(codec_.startBitrate), codec_.maxFramerate));
  SetRates(RateControlParameters(allocation, codec_.maxFramerate));
  return WEBRTC_VIDEO_CODEC_OK;
}

bool NvidiaH264EncoderImpl::OpenSession(
#ifdef _WIN32
    ID3D11Device* device
#endif
) {
  if (!CloseSession()) return false;  // Do not consume another hardware slot.
  try {
    std::unique_ptr<NvEncoder> next;
    auto format = nv_format_;
#ifdef _WIN32
    if (device) {
      format = NV_ENC_BUFFER_FORMAT_NV12;
      next = std::make_unique<livekit_ffi::NvencD3D11>(device, codec_.width, codec_.height);
    } else
#endif
    {
      if (cu_memory_type_ != CU_MEMORYTYPE_DEVICE || cuCtxSetCurrent(cu_context_) != CUDA_SUCCESS)
        return false;
      next = std::make_unique<NvEncoderCuda>(cu_context_, codec_.width, codec_.height, nv_format_, 0);
    }

    nv_initialize_params_ = {};
    nv_encode_config_ = {};
    nv_initialize_params_.version = NV_ENC_INITIALIZE_PARAMS_VER;
    nv_encode_config_.version = NV_ENC_CONFIG_VER;
    nv_initialize_params_.encodeConfig = &nv_encode_config_;
    next->CreateDefaultEncoderParams(&nv_initialize_params_, NV_ENC_CODEC_H264_GUID,
        NV_ENC_PRESET_P4_GUID, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY);
    nv_initialize_params_.bufferFormat = format;
    nv_encode_config_.profileGUID = nv_profile_guid_;
    nv_encode_config_.gopLength = NVENC_INFINITE_GOPLENGTH;
    nv_encode_config_.frameIntervalP = 1;
    nv_encode_config_.encodeCodecConfig.h264Config.level = nv_enc_level_;
    nv_encode_config_.encodeCodecConfig.h264Config.idrPeriod = NVENC_INFINITE_GOPLENGTH;
    nv_encode_config_.rcParams.version = NV_ENC_RC_PARAMS_VER;
#ifdef _WIN32
    if (device) {
      // Keep the DXGI path at zero output delay. Each packet must correspond
      // to the frame just handed to the encoder (including simulcast layers).
      nv_encode_config_.rcParams.enableLookahead = 0;
      nv_encode_config_.rcParams.lookaheadDepth = 0;
    }
#endif
    const auto bps = configuration_.target_bps;
    const auto fps = RoundFps(configuration_.max_frame_rate);
    ApplyNvencRates(nv_initialize_params_, nv_encode_config_, bps, fps);
    next->CreateEncoder(&nv_initialize_params_);
    encoder_ = std::move(next);
#ifdef _WIN32
    dxgi_logged_ = false;
#endif
    applied_bps_ = bps;
    applied_fps_ = fps;
    configuration_.key_frame_request = true;
    return true;
  } catch (const NVENCException& e) {
    RTC_LOG(LS_ERROR) << "Failed Initialize NvEncoder " << e.what();
    return false;
  }
}

bool NvidiaH264EncoderImpl::CloseSession() {
  if (encoder_) {
    if (!encoder_->DestroyEncoder()) {
      // Kept for a later retry, but unusable: Encode() falls back to software.
      RTC_LOG(LS_ERROR) << "NVENC session could not be closed; not opening another";
      return false;
    }
    encoder_.reset();
  }
  return true;
}

#ifdef _WIN32
bool NvidiaH264EncoderImpl::FallbackToCuda(const std::shared_ptr<livekit_ffi::DxgiFrame>& failed_surface) {
  RTC_LOG(LS_WARNING) << "NVENC D3D11 unavailable; continuing with CUDA upload";
  if (failed_surface) failed_surface->DisableDirect();
  dxgi_disabled_ = true;
  dxgi_logged_ = false;
  dxgi_scaler_.reset();
  last_dxgi_.reset();
  return OpenSession();
}
#endif

int32_t NvidiaH264EncoderImpl::RegisterEncodeCompleteCallback(
    EncodedImageCallback* callback) {
  encoded_image_callback_ = callback;
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t NvidiaH264EncoderImpl::Release() {
  if (!CloseSession()) return WEBRTC_VIDEO_CODEC_ERROR;
#ifdef _WIN32
  dxgi_disabled_ = false;
  dxgi_logged_ = false;
  dxgi_scaler_.reset();
  last_dxgi_.reset();
  scaled_i420_ = nullptr;
#endif
  if (cu_scaled_array_) {
    cuArrayDestroy(cu_scaled_array_);
    cu_scaled_array_ = nullptr;
  }
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t NvidiaH264EncoderImpl::Encode(
    const VideoFrame& input_frame,
    const std::vector<VideoFrameType>* frame_types) {
  if (!encoder_) {
    ReportError();
#ifdef _WIN32
    if (dxgi_disabled_) return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
#endif
    return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
  }
  if (!encoder_->IsUsable()) {
    // A teardown failed half-way: its buffers may be gone (Discord 2, patch 17).
    ReportError();
    return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
  }
  if (!encoded_image_callback_) {
    RTC_LOG(LS_WARNING)
        << "InitEncode() has been called, but a callback function "
           "has not been set with RegisterEncodeCompleteCallback()";
    ReportError();
    return WEBRTC_VIDEO_CODEC_UNINITIALIZED;
  }

  if (!configuration_.sending ||
      (frame_types && !frame_types->empty() && (*frame_types)[0] == VideoFrameType::kEmptyFrame)) {
    return WEBRTC_VIDEO_CODEC_NO_OUTPUT;
  }

  const bool key_requested = frame_types && !frame_types->empty() &&
      (*frame_types)[0] == VideoFrameType::kVideoFrameKey;

  auto make_picture_params = [&] {
    NV_ENC_PIC_PARAMS params{};
    params.version = NV_ENC_PIC_PARAMS_VER;
    if (key_requested || configuration_.key_frame_request) {
      params.encodePicFlags = NV_ENC_PIC_FLAG_FORCEINTRA |
          NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
    }
    return params;
  };

  std::vector<std::vector<uint8_t>> bit_stream;
  bool encoded = false;

#ifdef _WIN32
  auto* native = livekit_ffi::DxgiVideoFrameBuffer::FromNative(input_frame.video_frame_buffer().get());
  std::shared_ptr<livekit_ffi::DxgiFrame> surface;
  if (native && !dxgi_disabled_) {
    const auto& capture_surface = native->frame();
    const bool matching_session = encoder_->GetDeviceType() == NV_ENC_DEVICE_TYPE_DIRECTX &&
        encoder_->GetDevice() == capture_surface->device();
    if (!matching_session && !livekit_ffi::NvencD3D11::IsNvidiaDevice(capture_surface->device())) {
      // A normal D3D11 shared texture cannot cross adapters. Keep the CUDA
      // path when WGC could not use the preferred NVIDIA adapter.
      RTC_LOG(LS_INFO) << "NVENC D3D11 capture adapter is not NVIDIA; using CUDA upload";
      capture_surface->DisableDirect();
      dxgi_disabled_ = true;
    } else if (native->width() == configuration_.width && native->height() == configuration_.height) {
      surface = capture_surface;
    } else {
      // WebRTC may pass the full native texture to each simulcast encoder.
      if (!dxgi_scaler_) dxgi_scaler_ = std::make_unique<livekit_ffi::DxgiScaler>();
      int32_t status = 0;
      surface = dxgi_scaler_->Scale(capture_surface, configuration_.width,
                                    configuration_.height, status);
      if (!surface && status == S_FALSE) return WEBRTC_VIDEO_CODEC_OK;
      if (!surface) {
        RTC_LOG(LS_WARNING) << "NVENC D3D11 scaling unavailable; using CUDA for this layer";
        dxgi_disabled_ = true;
        dxgi_scaler_.reset();
      }
    }
  }

  if (surface) {
    if (encoder_->GetDeviceType() != NV_ENC_DEVICE_TYPE_DIRECTX || encoder_->GetDevice() != surface->device()) {
      if (!OpenSession(surface->device())) {
        if (!FallbackToCuda(surface)) return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
        surface.reset();
      }
    }
  }

  if (surface) {
    try {
      auto* dxgi_encoder = static_cast<livekit_ffi::NvencD3D11*>(encoder_.get());
      dxgi_encoder->CopyTexture(surface->texture());
      auto params = make_picture_params();
      dxgi_encoder->EncodeFrame(bit_stream, &params);
      if (bit_stream.size() != 1 || bit_stream.front().empty()) {
        NVENC_THROW_ERROR("Unexpected output in zero-delay DirectX NVENC session", NV_ENC_ERR_GENERIC);
      }
      encoded = true;
      last_dxgi_ = surface;
      if (!dxgi_logged_) {
        RTC_LOG(LS_INFO) << "NVIDIA H264 NVENC D3D11 encoded a GPU NV12 surface";
        dxgi_logged_ = true;
      }
    } catch (const NVENCException& e) {
      RTC_LOG(LS_WARNING) << "NVENC D3D11 encode failed: " << e.what();
      bit_stream.clear();
      if (!FallbackToCuda(surface)) return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
    }
  } else if (encoder_->GetDeviceType() == NV_ENC_DEVICE_TYPE_DIRECTX) {
    // CPU input can arrive when WebRTC crops a frame or the native route
    // becomes unavailable. Reopen CUDA for this encoder, preserving others.
    if (!FallbackToCuda(nullptr)) return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
  }
#endif

  if (!encoded) {
    auto frame_buffer = input_frame.video_frame_buffer()->ToI420();
    if (!frame_buffer) return WEBRTC_VIDEO_CODEC_ENCODER_FAILURE;
#ifdef _WIN32
    if (frame_buffer->width() != configuration_.width || frame_buffer->height() != configuration_.height) {
      if (!scaled_i420_ || scaled_i420_->width() != configuration_.width ||
          scaled_i420_->height() != configuration_.height) {
        scaled_i420_ = I420Buffer::Create(configuration_.width, configuration_.height);
      }
      // CopyI420BufferToDeviceFrame consumes the pixels during this Encode call.
      scaled_i420_->ScaleFrom(*frame_buffer);
      frame_buffer = scaled_i420_;
    }
#endif
    if (configuration_.width != frame_buffer->width() || configuration_.height != frame_buffer->height())
      return WEBRTC_VIDEO_CODEC_ERR_PARAMETER;
    try {
      const NvEncInputFrame* input = encoder_->GetNextInputFrame();
      CopyI420BufferToDeviceFrame(cu_context_, *frame_buffer, *input);
      auto params = make_picture_params();
      encoder_->EncodeFrame(bit_stream, &params);
    } catch (const NVENCException& e) {
      RTC_LOG(LS_ERROR) << "Failed EncodeFrame NvEncoder " << e.what();
#ifdef _WIN32
      return WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE;
#else
      return WEBRTC_VIDEO_CODEC_ENCODER_FAILURE;
#endif
    }
  }

  configuration_.key_frame_request = false;
  for (auto& packet : bit_stream) {
    int32_t result = ProcessEncodedFrame(packet, input_frame);
    if (result != WEBRTC_VIDEO_CODEC_OK) return result;
  }
  return WEBRTC_VIDEO_CODEC_OK;
}

int32_t NvidiaH264EncoderImpl::ProcessEncodedFrame(
    std::vector<uint8_t>& packet,
    const ::webrtc::VideoFrame& inputFrame) {
  encoded_image_._encodedWidth = encoder_->GetEncodeWidth();
  encoded_image_._encodedHeight = encoder_->GetEncodeHeight();
  encoded_image_.SetRtpTimestamp(inputFrame.rtp_timestamp());
  encoded_image_.SetSimulcastIndex(0);
  encoded_image_.ntp_time_ms_ = inputFrame.ntp_time_ms();
  encoded_image_.capture_time_ms_ = inputFrame.render_time_ms();
  encoded_image_.rotation_ = inputFrame.rotation();
  encoded_image_.content_type_ = VideoContentType::UNSPECIFIED;
  encoded_image_.timing_.flags = VideoSendTiming::kInvalid;
  encoded_image_._frameType = VideoFrameType::kVideoFrameDelta;
  encoded_image_.qp_ = -1;
  encoded_image_.SetColorSpace(inputFrame.color_space());
  std::vector<H264::NaluIndex> naluIndices =
      H264::FindNaluIndices(MakeArrayView(packet.data(), packet.size()));
  for (uint32_t i = 0; i < naluIndices.size(); i++) {
    const H264::NaluType naluType =
        H264::ParseNaluType(packet[naluIndices[i].payload_start_offset]);
    if (naluType == H264::kIdr) {
      encoded_image_._frameType = VideoFrameType::kVideoFrameKey;
      break;
    }
  }

  encoded_image_.SetEncodedData(
      EncodedImageBuffer::Create(packet.data(), packet.size()));
  encoded_image_.set_size(packet.size());

  h264_bitstream_parser_.ParseBitstream(encoded_image_);
  encoded_image_.qp_ = h264_bitstream_parser_.GetLastSliceQp().value_or(-1);

  CodecSpecificInfo codecInfo;
  codecInfo.codecType = kVideoCodecH264;
  codecInfo.codecSpecific.H264.packetization_mode =
      H264PacketizationMode::NonInterleaved;
  codecInfo.codecSpecific.H264.temporal_idx = kNoTemporalIdx;
  codecInfo.codecSpecific.H264.base_layer_sync = false;
  codecInfo.codecSpecific.H264.idr_frame =
      encoded_image_._frameType == VideoFrameType::kVideoFrameKey;

  const auto result =
      encoded_image_callback_->OnEncodedImage(encoded_image_, &codecInfo);
  if (result.error != EncodedImageCallback::Result::OK) {
    RTC_LOG(LS_ERROR) << "Encode m_encodedCompleteCallback failed "
                      << result.error;
    return WEBRTC_VIDEO_CODEC_ERROR;
  }
  return WEBRTC_VIDEO_CODEC_OK;
}

VideoEncoder::EncoderInfo NvidiaH264EncoderImpl::GetEncoderInfo() const {
  EncoderInfo info;
#ifdef _WIN32
  info.supports_native_handle = true;
  info.implementation_name = encoder_ && encoder_->GetDeviceType() == NV_ENC_DEVICE_TYPE_DIRECTX
      ? "NVIDIA H264 NVENC D3D11" : "NVIDIA H264 Encoder";
#else
  info.supports_native_handle = false;
  info.implementation_name = "NVIDIA H264 Encoder";
#endif
  info.scaling_settings = VideoEncoder::ScalingSettings::kOff;
  info.is_hardware_accelerated = true;
  info.supports_simulcast = false;
  info.preferred_pixel_formats = {VideoFrameBuffer::Type::kI420};
  return info;
}

void NvidiaH264EncoderImpl::SetRates(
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
    ReconfigureRates();
  } else {
    configuration_.SetStreamState(false);
  }
}

// Discord 2 (patch 12): apply WebRTC's bitrate and frame rate to the running
// NVENC session. Upstream only stored them, so the encoder kept its start
// bitrate (a few hundred kbps) for the whole session, or overshot the pacer
// when the bandwidth estimate dropped. Reconfigure() changes rate control
// without resetting the encoder or forcing an IDR.
void NvidiaH264EncoderImpl::ReconfigureRates() {
  const uint32_t bps = configuration_.target_bps;
  const uint32_t fps = RoundFps(configuration_.max_frame_rate);
  if (!encoder_ || !encoder_->IsUsable() || (bps == applied_bps_ && fps == applied_fps_)) {
    return;
  }

  ApplyNvencRates(nv_initialize_params_, nv_encode_config_, bps, fps);
  NV_ENC_RECONFIGURE_PARAMS reconfigure = {};
  reconfigure.version = NV_ENC_RECONFIGURE_PARAMS_VER;
  reconfigure.reInitEncodeParams = nv_initialize_params_;
  reconfigure.reInitEncodeParams.encodeConfig = &nv_encode_config_;
  reconfigure.resetEncoder = 0;
  reconfigure.forceIDR = 0;
  try {
    encoder_->Reconfigure(&reconfigure);
  } catch (const NVENCException& e) {
    RTC_LOG(LS_WARNING) << "NVENC Reconfigure(" << bps << " bps, " << fps
                        << " fps) failed: " << e.what();
#ifdef _WIN32
    if (encoder_->GetDeviceType() == NV_ENC_DEVICE_TYPE_DIRECTX) {
      // Reopening CUDA uses the current configuration_ rate and forces IDR.
      FallbackToCuda(last_dxgi_.lock());
      return;
    }
#endif
    // Keep the previous values in the encoder config so the next attempt
    // compares against what NVENC really runs with.
    ApplyNvencRates(nv_initialize_params_, nv_encode_config_, applied_bps_,
                    applied_fps_);
    return;
  }
  applied_bps_ = bps;
  applied_fps_ = fps;
}

void NvidiaH264EncoderImpl::LayerConfig::SetStreamState(bool send_stream) {
  if (send_stream && !sending) {
    // Need a key frame if we have not sent this stream before.
    key_frame_request = true;
  }
  sending = send_stream;
}

}  // namespace webrtc
