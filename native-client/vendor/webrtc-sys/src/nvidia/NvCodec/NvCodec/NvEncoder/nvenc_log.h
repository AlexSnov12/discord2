// Discord 2: logging for the patched NVENC teardown (see DISCORD2_PATCHES.md, patch 17).
// In the engine this is RTC_LOG, which reaches native-client.log through the libwebrtc
// log sink. The standalone Windows teardown test (tests/nvenc_teardown_test.cpp) defines
// NVENC_TEARDOWN_STANDALONE_TEST and prints to stderr instead.
#pragma once

#if defined(NVENC_TEARDOWN_STANDALONE_TEST)
#include <iostream>
namespace nvenc_log {
struct Line {
  ~Line() { std::cerr << std::endl; }
  template <typename T>
  Line& operator<<(const T& value) {
    std::cerr << value;
    return *this;
  }
};
}  // namespace nvenc_log
#define NVENC_LOG(severity) ::nvenc_log::Line()
#else
#include "rtc_base/logging.h"
#define NVENC_LOG(severity) RTC_LOG(severity)
#endif
