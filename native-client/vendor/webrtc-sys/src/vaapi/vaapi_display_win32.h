#ifndef VAAPI_DISPLAY_WIN32_H_
#define VAAPI_DISPLAY_WIN32_H_

// va_win32.h pulls in <windows.h>; keep its min/max macros out of WebRTC headers.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <va/va.h>
#include <va/va_win32.h>
#include <optional>

namespace livekit_ffi {

// VAAPI win32 display wrapper class
class VaapiDisplayWin32 {
 public:
  VaapiDisplayWin32();
  VaapiDisplayWin32(const VaapiDisplayWin32&) = delete;
  ~VaapiDisplayWin32() = default;

  // Opens the first candidate adapter (DISCORD2_VAAPI_ADAPTER_LUIDS, else the default)
  // that can encode H.264.
  bool Open();

  // Check if the VAAPI display is open
  bool isOpen() const;
  
  // Close the VAAPI display
  void Close();

  // Get the VAAPI display handle
  VADisplay display() const { return va_display_; }
  const std::optional<LUID>& adapter_luid() const { return adapter_luid_; }

 private:
  VADisplay va_display_ = nullptr;
  std::optional<LUID> adapter_luid_;
};

}  // namespace livekit_ffi

#endif  // VAAPI_DISPLAY_WIN32_H_
