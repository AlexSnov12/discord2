#ifndef DISCORD2_MF_SESSION_H_
#define DISCORD2_MF_SESSION_H_

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

struct ID3D11Device;

namespace livekit_ffi {
class DxgiFrame;

struct MfEncodedFrame {
  int64_t timestamp;
  std::vector<uint8_t> bytes;
};

enum class MfRateUpdate { Applied, Reopened, Failed };

// Hardware MFTs work asynchronously even with system-memory NV12 input.
// All methods are called on the WebRTC encoder sequence; pending input and
// output are bounded so a stalled driver cannot accumulate screen frames.
class MfSession {
 public:
  MfSession();
  ~MfSession();
  bool Open(uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate);
  bool OpenDxgi(uint32_t width, uint32_t height, uint32_t fps, uint32_t bitrate,
                ID3D11Device* device);
  ID3D11Device* DxgiDevice() const;
  static bool Probe();
  MfRateUpdate SetBitrate(uint32_t bitrate);
  bool Encode(const std::vector<uint8_t>& nv12, int64_t timestamp,
              int64_t duration, bool key_frame, bool& accepted,
              std::vector<MfEncodedFrame>& output, int wait_ms = 8);
  bool EncodeDxgi(const std::shared_ptr<DxgiFrame>& frame, int64_t timestamp,
                 int64_t duration, bool key_frame, bool& accepted,
                 std::vector<MfEncodedFrame>& output, int wait_ms = 8);
  const std::vector<uint8_t>& SequenceHeader() const;
  const std::string& Name() const;

 private:
  bool OpenInternal(uint32_t width, uint32_t height, uint32_t fps,
                    uint32_t bitrate, bool verify_output, ID3D11Device* device = nullptr);
  bool EncodeInput(const std::vector<uint8_t>* nv12, const std::shared_ptr<DxgiFrame>& dxgi,
                   int64_t timestamp, int64_t duration, bool key_frame, bool& accepted,
                   std::vector<MfEncodedFrame>& output, int wait_ms);
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

}  // namespace livekit_ffi
#endif
