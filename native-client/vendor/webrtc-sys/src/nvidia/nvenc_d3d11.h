#pragma once

#ifdef _WIN32
#include <d3d11.h>
#include <memory>
#include <vector>

#include "NvEncoder/NvEncoder.h"

namespace livekit_ffi {

// Windows H.264 NVENC session on the capture device. Input slots are GPU-only
// NV12 textures registered once. NvEncoder owns mapping, encoding and completion
// of each slot; a GPU-to-GPU copy fills the next slot without mapping pixels.
class NvencD3D11 final : public NvEncoder {
 public:
  NvencD3D11(ID3D11Device* device, uint32_t width, uint32_t height);
  ~NvencD3D11() override;
  bool DestroyEncoder() override;

  static bool IsNvidiaDevice(ID3D11Device* device);
  void CopyTexture(ID3D11Texture2D* source);

 private:
  void AllocateInputBuffers(int32_t count) override;
  void ReleaseInputBuffers() override;

  template <class T> struct ReleaseCom {
    void operator()(T* ptr) const { if (ptr) ptr->Release(); }
  };
  template <class T> using ComOwner = std::unique_ptr<T, ReleaseCom<T>>;

  ComOwner<ID3D11Device> device_;
  ComOwner<ID3D11DeviceContext> context_;
  std::vector<ComOwner<ID3D11Texture2D>> textures_;
};

}  // namespace livekit_ffi
#endif
