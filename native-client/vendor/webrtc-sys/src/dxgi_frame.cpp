#include "livekit/dxgi_frame.h"
#include <d3d11_4.h>
#include <dxgi1_4.h>

namespace livekit_ffi {
namespace {
template <typename T> struct ReleaseCom {
  void operator()(T* ptr) const { if (ptr) ptr->Release(); }
};
template <typename T> using ComOwner = std::unique_ptr<T, ReleaseCom<T>>;
constexpr size_t kMaxSurfaces = 16;
}

DxgiFrame::DxgiFrame(ID3D11Device* device, ID3D11Texture2D* texture,
                     uint32_t width, uint32_t height,
                     std::shared_ptr<std::atomic<bool>> enabled,
                     std::shared_ptr<DxgiReadbackCache> readback)
    : device_(device), texture_(texture), width_(width), height_(height),
      enabled_(std::move(enabled)), readback_(std::move(readback)) {
  device_->AddRef();
  texture_->AddRef();
}

DxgiFrame::~DxgiFrame() {
  texture_->Release();
  device_->Release();
}

std::shared_ptr<DxgiFrame> DxgiFramePool::Copy(size_t address, int32_t& status) {
  status = E_FAIL;
  if (!enabled_->load() || !address) return nullptr;
  auto* source = reinterpret_cast<ID3D11Texture2D*>(address);
  D3D11_TEXTURE2D_DESC desc{};
  source->GetDesc(&desc);
  if (desc.Format != DXGI_FORMAT_NV12 || desc.MipLevels != 1 || desc.ArraySize != 1 ||
      desc.SampleDesc.Count != 1 || !desc.Width || !desc.Height) return nullptr;
  ID3D11Device* raw_device = nullptr;
  source->GetDevice(&raw_device);
  ComOwner<ID3D11Device> device(raw_device);
  ID3D11DeviceContext* raw_context = nullptr;
  device->GetImmediateContext(&raw_context);
  ComOwner<ID3D11DeviceContext> context(raw_context);
  if (!frames_.empty() && (frames_.front()->device() != device.get() ||
      frames_.front()->width() != desc.Width || frames_.front()->height() != desc.Height)) {
    frames_.clear();  // Consumers still own any in-flight surfaces from the old size.
    readback_ = std::make_shared<DxgiReadbackCache>();
  }
  if (frames_.empty()) {
    // The capture callback and WebRTC/MF share this immediate context.
    ID3D11Multithread* raw_protection = nullptr;
    status = context->QueryInterface(__uuidof(ID3D11Multithread), reinterpret_cast<void**>(&raw_protection));
    ComOwner<ID3D11Multithread> protection(raw_protection);
    if (FAILED(status)) return nullptr;
    protection->SetMultithreadProtected(TRUE);
  }
  std::shared_ptr<DxgiFrame> frame;
  for (const auto& entry : frames_) {
    if (entry.use_count() == 1) { frame = entry; break; }
  }
  if (!frame) {
    if (frames_.size() >= kMaxSurfaces) { status = S_FALSE; return nullptr; }
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.CPUAccessFlags = 0;
    desc.MiscFlags = 0;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_VIDEO_ENCODER;
    ID3D11Texture2D* raw_texture = nullptr;
    status = device->CreateTexture2D(&desc, nullptr, &raw_texture);
    if (FAILED(status)) {
      desc.BindFlags = D3D11_BIND_RENDER_TARGET;
      status = device->CreateTexture2D(&desc, nullptr, &raw_texture);
    }
    ComOwner<ID3D11Texture2D> texture(raw_texture);
    if (FAILED(status) || !texture) return nullptr;
    frame = std::make_shared<DxgiFrame>(device.get(), texture.get(), desc.Width, desc.Height,
                                        enabled_, readback_);
    frames_.push_back(frame);
  }
  context->CopyResource(frame->texture(), source);
  status = device->GetDeviceRemovedReason();
  return SUCCEEDED(status) ? frame : nullptr;
}

std::unique_ptr<DxgiFramePool> new_dxgi_frame_pool() {
  return std::make_unique<DxgiFramePool>();
}

struct DxgiScaler::Impl {
  ComOwner<ID3D11Device> device;
  ComOwner<ID3D11DeviceContext> context;
  ComOwner<ID3D11VideoDevice> video;
  ComOwner<ID3D11VideoContext1> video_context;
  ComOwner<ID3D11VideoProcessorEnumerator> enumerator;
  ComOwner<ID3D11VideoProcessor> processor;
  ComOwner<ID3D11Texture2D> output;
  ComOwner<ID3D11VideoProcessorOutputView> output_view;
  DxgiFramePool pool;
  uint32_t sw = 0, sh = 0, dw = 0, dh = 0;

  bool Init(const DxgiFrame& source, uint32_t w, uint32_t h) {
    source.device()->AddRef();
    device.reset(source.device());
    ID3D11DeviceContext* ctx = nullptr;
    device->GetImmediateContext(&ctx);
    context.reset(ctx);
    ID3D11VideoDevice* vd = nullptr;
    if (FAILED(device->QueryInterface(__uuidof(ID3D11VideoDevice), reinterpret_cast<void**>(&vd)))) return false;
    video.reset(vd);
    ID3D11VideoContext1* vc = nullptr;
    if (FAILED(context->QueryInterface(__uuidof(ID3D11VideoContext1), reinterpret_cast<void**>(&vc)))) return false;
    video_context.reset(vc);
    sw = source.width(); sh = source.height(); dw = w; dh = h;
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC desc{};
    desc.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    desc.InputFrameRate = desc.OutputFrameRate = {60, 1};
    desc.InputWidth = sw; desc.InputHeight = sh;
    desc.OutputWidth = dw; desc.OutputHeight = dh;
    desc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
    ID3D11VideoProcessorEnumerator* en = nullptr;
    if (FAILED(video->CreateVideoProcessorEnumerator(&desc, &en))) return false;
    enumerator.reset(en);
    ID3D11VideoProcessorEnumerator1* raw_check = nullptr;
    if (FAILED(en->QueryInterface(__uuidof(ID3D11VideoProcessorEnumerator1), reinterpret_cast<void**>(&raw_check)))) return false;
    ComOwner<ID3D11VideoProcessorEnumerator1> check(raw_check);
    constexpr auto color = DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601;
    BOOL supported = FALSE;
    if (FAILED(check->CheckVideoProcessorFormatConversion(DXGI_FORMAT_NV12, color,
          DXGI_FORMAT_NV12, color, &supported)) || !supported) return false;
    ID3D11VideoProcessor* vp = nullptr;
    if (FAILED(video->CreateVideoProcessor(en, 0, &vp))) return false;
    processor.reset(vp);
    const RECT src{0, 0, static_cast<LONG>(sw), static_cast<LONG>(sh)};
    const RECT dst{0, 0, static_cast<LONG>(dw), static_cast<LONG>(dh)};
    vc->VideoProcessorSetStreamColorSpace1(vp, 0, color);
    vc->VideoProcessorSetOutputColorSpace1(vp, color);
    vc->VideoProcessorSetStreamFrameFormat(vp, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
    vc->VideoProcessorSetStreamAutoProcessingMode(vp, 0, FALSE);
    vc->VideoProcessorSetStreamSourceRect(vp, 0, TRUE, &src);
    vc->VideoProcessorSetStreamDestRect(vp, 0, TRUE, &dst);
    vc->VideoProcessorSetOutputTargetRect(vp, TRUE, &dst);
    D3D11_TEXTURE2D_DESC texture{};
    texture.Width = dw; texture.Height = dh;
    texture.MipLevels = texture.ArraySize = texture.SampleDesc.Count = 1;
    texture.Format = DXGI_FORMAT_NV12;
    texture.Usage = D3D11_USAGE_DEFAULT;
    texture.BindFlags = D3D11_BIND_RENDER_TARGET;
    ID3D11Texture2D* raw_output = nullptr;
    if (FAILED(device->CreateTexture2D(&texture, nullptr, &raw_output))) return false;
    output.reset(raw_output);
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC view{};
    view.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    ID3D11VideoProcessorOutputView* ov = nullptr;
    if (FAILED(video->CreateVideoProcessorOutputView(output.get(), en, &view, &ov))) return false;
    output_view.reset(ov);
    return true;
  }
};

DxgiScaler::DxgiScaler() = default;
DxgiScaler::~DxgiScaler() = default;

std::shared_ptr<DxgiFrame> DxgiScaler::Scale(const std::shared_ptr<DxgiFrame>& source,
                                             uint32_t w, uint32_t h, int32_t& status) {
  status = E_FAIL;
  if (!source || !w || !h || (w & 1) || (h & 1)) return nullptr;
  if (source->width() == w && source->height() == h) { status = S_OK; return source; }
  if (!impl_ || impl_->device.get() != source->device() || impl_->sw != source->width() ||
      impl_->sh != source->height() || impl_->dw != w || impl_->dh != h) {
    auto next = std::make_unique<Impl>();
    if (!next->Init(*source, w, h)) return nullptr;
    impl_ = std::move(next);
  }
  auto& s = *impl_;
  D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC view{};
  view.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
  ID3D11VideoProcessorInputView* iv = nullptr;
  if (FAILED(s.video->CreateVideoProcessorInputView(source->texture(), s.enumerator.get(), &view, &iv))) return nullptr;
  ComOwner<ID3D11VideoProcessorInputView> input(iv);
  D3D11_VIDEO_PROCESSOR_STREAM stream{};
  stream.Enable = TRUE;
  stream.pInputSurface = iv;
  if (FAILED(s.video_context->VideoProcessorBlt(s.processor.get(), s.output_view.get(), 0, 1, &stream))) return nullptr;
  return s.pool.Copy(reinterpret_cast<size_t>(s.output.get()), status);
}
}  // namespace livekit_ffi
