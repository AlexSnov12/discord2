// Discord 2: see discord2_encoder_stats.h.
#include "discord2_encoder_stats.h"

#include <mutex>

namespace {

constexpr int kSlots = 8;

struct Slot {
  bool used = false;
  Discord2EncoderStats stats = {};
};

std::mutex g_mutex;
Slot g_slots[kSlots];
uint64_t g_next_instance = 1;

Discord2EncoderStats* Get(int slot) {
  if (slot < 0 || slot >= kSlots || !g_slots[slot].used) {
    return nullptr;
  }
  return &g_slots[slot].stats;
}

}  // namespace

extern "C" size_t discord2_encoder_stats_size(void) {
  return sizeof(Discord2EncoderStats);
}

extern "C" size_t discord2_encoder_stats_snapshot(Discord2EncoderStats* out,
                                                  size_t max) {
  if (out == nullptr) {
    return 0;
  }
  std::lock_guard<std::mutex> lock(g_mutex);
  size_t n = 0;
  for (int i = 0; i < kSlots && n < max; ++i) {
    if (g_slots[i].used) {
      out[n++] = g_slots[i].stats;
    }
  }
  return n;
}

namespace discord2 {

int EncoderStatsRegister(uint32_t width, uint32_t height) {
  std::lock_guard<std::mutex> lock(g_mutex);
  for (int i = 0; i < kSlots; ++i) {
    if (!g_slots[i].used) {
      g_slots[i].used = true;
      g_slots[i].stats = {};
      g_slots[i].stats.instance_id = g_next_instance++;
      g_slots[i].stats.width = width;
      g_slots[i].stats.height = height;
      return i;
    }
  }
  return -1;
}

void EncoderStatsUnregister(int slot) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (slot >= 0 && slot < kSlots) {
    g_slots[slot].used = false;
  }
}

void EncoderStatsConfig(int slot, uint32_t target_bps, uint32_t framerate,
                        int32_t rc_mode, uint32_t min_qp, uint32_t max_qp) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (auto* s = Get(slot)) {
    s->target_bps = target_bps;
    s->framerate = framerate;
    s->rc_mode = rc_mode;
    s->min_qp = min_qp;
    s->max_qp = max_qp;
  }
}

void EncoderStatsFrameIn(int slot) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (auto* s = Get(slot)) {
    s->frames_in++;
  }
}

void EncoderStatsFrameOut(int slot, size_t bytes, int qp) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (auto* s = Get(slot)) {
    s->frames_encoded++;
    s->bytes += bytes;
    if (qp > 0) {
      s->qp_sum += static_cast<uint64_t>(qp);
    }
    if (bytes > s->max_frame_bytes) {
      s->max_frame_bytes = bytes;
    }
  }
}

void EncoderStatsFrameFailed(int slot) {
  std::lock_guard<std::mutex> lock(g_mutex);
  if (auto* s = Get(slot)) {
    s->frames_failed++;
  }
}

}  // namespace discord2
