#ifndef DISCORD2_MF_ENCODER_FACTORY_H_
#define DISCORD2_MF_ENCODER_FACTORY_H_

#include "api/video_codecs/video_encoder_factory.h"

namespace webrtc {

class MediaFoundationEncoderFactory final : public VideoEncoderFactory {
 public:
  static bool IsSupported();
  std::vector<SdpVideoFormat> GetSupportedFormats() const override;
  std::vector<SdpVideoFormat> GetImplementations() const override {
    return GetSupportedFormats();
  }
  std::unique_ptr<VideoEncoder> Create(const Environment& env,
                                       const SdpVideoFormat& format) override;
};

}  // namespace webrtc
#endif
