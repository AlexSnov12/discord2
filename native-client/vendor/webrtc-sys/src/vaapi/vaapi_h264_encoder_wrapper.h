#ifndef VAAPI_H264_ENCODER_WRAPPER_H_
#define VAAPI_H264_ENCODER_WRAPPER_H_

#include <stdbool.h>
#include <stdint.h>
#include <va/va.h>
#include <va/va_enc_h264.h>

#include <memory>
#include <vector>

#if defined(_WIN32)
#include "vaapi_display_win32.h"
#include "vaon12_shared_input.h"
using VaapiDisplay = livekit_ffi::VaapiDisplayWin32;
#elif defined(__linux__)
#include "vaapi_display_drm.h"
using VaapiDisplay = livekit_ffi::VaapiDisplayDrm ;
#endif
#define SURFACE_NUM 16 /* 16 surfaces for reference */

typedef struct {
  // one of: VAProfileH264ConstrainedBaseline, VAProfileH264Main,
  // VAProfileH264High
  VAProfile h264_profile;
  int h264_entropy_mode;
  int frame_width;
  int frame_height;
  int frame_rate;
  uint32_t bitrate;
  int initial_qp;
  int minimal_qp;
  // Discord 2: explicit QP ceiling (Mesa needs both bounds once one is set).
  int maximal_qp;
  int intra_period;
  int intra_idr_period;
  int ip_period;
  int rc_mode;
} VA264Config;

typedef struct {
  VADisplay va_dpy;

  VAConfigAttrib attrib[VAConfigAttribTypeMax];
  VAConfigAttrib config_attrib[VAConfigAttribTypeMax];
  int config_attrib_num;
  int enc_packed_header_idx;
  VASurfaceID src_surface[SURFACE_NUM];
  VABufferID coded_buf[SURFACE_NUM];
  VASurfaceID ref_surface[SURFACE_NUM];
  VAConfigID config_id;
  VAContextID context_id;
  VAEncSequenceParameterBufferH264 seq_param;
  VAEncPictureParameterBufferH264 pic_param;
  VAEncSliceParameterBufferH264 slice_param;
  VAPictureH264 current_curr_pic;
  VAPictureH264 reference_frames[SURFACE_NUM];
  VAPictureH264 ref_pic_list0_p[SURFACE_NUM * 2];
  VAPictureH264 ref_pic_list0_b[SURFACE_NUM * 2];
  VAPictureH264 ref_pic_list1_b[SURFACE_NUM * 2];

  // Default entrypoint for Encode
  int requested_entrypoint;
  int selected_entrypoint;

  uint32_t num_short_term;
  int constraint_set_flag;
  int h264_packedheader; /* support pack header? */
  int h264_maxref;
  int frame_width_mbaligned;
  int frame_height_mbaligned;
  uint32_t current_frame_num;
  int current_frame_type;
  uint64_t current_frame_encoding;
  uint64_t current_frame_display;
  uint64_t current_idr_display;

  uint8_t* encoded_buffer;
  VA264Config config;
  // Discord 2: rate control parameters changed since they were last rendered.
  bool rates_dirty;
  // Discord 2: calc_poc() state, per encoder instance (was function-static).
  int poc_msb_ref;
  int poc_lsb_ref;
  // Discord 2: every parameter buffer rendered for the current picture (misc,
  // sequence, picture, slice and packed headers), destroyed after vaEndPicture().
  // Mesa does not free them on vaRenderPicture(), so each frame leaked ~10 KB.
  VABufferID misc_bufs[16];
  int num_misc_bufs;
} VA264Context;

namespace livekit_ffi {

class VaapiH264EncoderWrapper {
 public:
  VaapiH264EncoderWrapper();
  ~VaapiH264EncoderWrapper();

  // Initialize the encoder with the given parameters.
  bool Initialize(int width,
                  int height,
                  int bitrate,
                  int intra_period,
                  int idr_period,
                  int ip_period,
                  int frame_rate,
                  VAProfile profile,
                  int rc_mode,
                  int min_qp,
                  bool enable_direct = false);

  // Discord 2: rate-control mode actually configured (VA_RC_*), and QP bounds.
  int rc_mode() const { return context_ ? context_->config.rc_mode : 0; }
  int min_qp() const { return context_ ? context_->config.minimal_qp : 0; }
  int max_qp() const { return context_ ? context_->config.maximal_qp : 0; }
  // Discord 2 (patch 14): profile and entropy coder actually configured (the
  // negotiated profile may have fallen back to Constrained Baseline).
  VAProfile profile() const {
    return context_ ? context_->config.h264_profile : VAProfileNone;
  }
  bool cabac() const { return context_ && context_->config.h264_entropy_mode; }

  // Encode a frame and return the encoded data.
  // Discord 2 (patch 13): with the plane strides (upstream assumed width and
  // width / 2). For NV12, `u` is the interleaved UV plane and `v` is unused.
  bool Encode(int fourcc,
              const uint8_t* y,
              int stride_y,
              const uint8_t* u,
              int stride_u,
              const uint8_t* v,
              int stride_v,
              bool forceIDR,
              std::vector<uint8_t>& output);

#ifdef _WIN32
  bool EncodeDxgi(ID3D11Texture2D* texture, bool forceIDR, std::vector<uint8_t>& output,
                  bool& restarted);
  bool DirectAvailable() const { return shared_input_ && !direct_failed_; }
#endif

  // Discord 2: remember that the rates changed so Encode() re-sends the rate
  // control parameters with the next frame. Upstream only stored them, so a new
  // bitrate/frame rate took effect at the next IDR (up to 5 s later).
  void UpdateRates(int frame_rate, int bitrate) {
    if (context_) {
      if (context_->config.frame_rate != frame_rate ||
          context_->config.bitrate != static_cast<uint32_t>(bitrate)) {
        context_->rates_dirty = true;
      }
      context_->config.frame_rate = frame_rate;
      context_->config.bitrate = bitrate;
    }
  }

  bool IsInitialized() const {
    return initialized_;
  }

  // Discord 2: whether the last successful Encode() produced an IDR, whatever
  // asked for it (forceIDR, the first frame, or the GOP). Upstream callers only
  // knew about forced IDRs and labelled the GOP's own IDRs as delta frames.
  bool last_frame_idr() const { return last_frame_idr_; }

  // Release resources.
  void Destroy();

 private:
  void BeginFrame(bool forceIDR);
  bool EncodePicture(VASurfaceID surface, std::vector<uint8_t>& output);
  void ResetContext();
  std::unique_ptr<VA264Context> context_;
  std::unique_ptr<VaapiDisplay> va_display_;
  bool initialized_ = false;
  bool last_frame_idr_ = false;
#ifdef _WIN32
  uint32_t nv12_image_fourcc_ = 0;
  std::unique_ptr<Vaon12SharedInput> shared_input_;
  bool direct_failed_ = false;
#endif
};

}  // namespace livekit_ffi

#endif  // VAAPI_H264_ENCODER_WRAPPER_H_
