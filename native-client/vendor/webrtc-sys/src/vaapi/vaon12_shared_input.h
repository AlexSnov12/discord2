#pragma once

#ifdef _WIN32
#include <d3d11.h>
#include <va/va_win32.h>

#include <memory>
#include <string>

namespace livekit_ffi {

// One reusable D3D12 NV12 allocation imported into VA and opened on the
// producer's D3D11 device. The caller synchronizes VA before the next Copy.
// Destroy after the VA context, while the display is still alive.
class Vaon12SharedInput {
 public:
  Vaon12SharedInput();
  ~Vaon12SharedInput();
  bool Open(VADisplay display, LUID adapter, unsigned width, unsigned height,
            std::string& error);
  bool Copy(ID3D11Texture2D* source, std::string& error);
  VASurfaceID surface() const;

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

bool Vaon12DirectEnabled();

}  // namespace livekit_ffi
#endif
