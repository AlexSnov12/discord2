// Discord 2: per-encoder counters of the VAAPI H.264 encoder, read by the engine's
// `screen_stats` (patch 11 in DISCORD2_PATCHES.md). Comparing `frames_in` with the
// frames the capturer delivered shows frames WebRTC dropped *before* the encoder
// (its frame dropper); `frames_in - frames_encoded` shows frames the encoder itself
// did not produce. Always compiled (also without VAAPI): then there are no slots.
#ifndef DISCORD2_ENCODER_STATS_H_
#define DISCORD2_ENCODER_STATS_H_

#include <stddef.h>
#include <stdint.h>

extern "C" {

// Layout shared with native-client/src/encoder_stats.rs (#[repr(C)]).
struct Discord2EncoderStats {
  uint64_t instance_id;     // changes when the encoder is re-created
  uint32_t width;
  uint32_t height;
  uint64_t frames_in;       // Encode() calls
  uint64_t frames_encoded;  // frames handed to WebRTC
  uint64_t frames_failed;   // driver errors
  uint64_t bytes;
  uint64_t qp_sum;
  uint64_t max_frame_bytes;  // largest frame since the encoder started
  uint32_t target_bps;       // last target from SetRates()
  uint32_t framerate;        // last frame rate from SetRates()
  int32_t rc_mode;           // VA_RC_* actually configured
  uint32_t min_qp;
  uint32_t max_qp;
  uint32_t reserved;
};

// Copies up to `max` live encoders into `out`; returns how many were copied.
size_t discord2_encoder_stats_snapshot(struct Discord2EncoderStats* out, size_t max);
// sizeof(Discord2EncoderStats), checked by the engine against its Rust mirror.
size_t discord2_encoder_stats_size(void);

}  // extern "C"

namespace discord2 {

// Registers an encoder and returns its slot (-1 when all slots are taken).
int EncoderStatsRegister(uint32_t width, uint32_t height);
void EncoderStatsUnregister(int slot);
void EncoderStatsConfig(int slot, uint32_t target_bps, uint32_t framerate,
                        int32_t rc_mode, uint32_t min_qp, uint32_t max_qp);
void EncoderStatsFrameIn(int slot);
void EncoderStatsFrameOut(int slot, size_t bytes, int qp);
void EncoderStatsFrameFailed(int slot);

}  // namespace discord2

#endif  // DISCORD2_ENCODER_STATS_H_
