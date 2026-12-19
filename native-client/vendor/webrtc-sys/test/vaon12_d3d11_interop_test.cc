// Standalone Windows experiment. It does not link WebRTC or the native engine.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <d3d11_4.h>
#include <d3d12.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <va/va_win32.h>
#include <va/va_enc_h264.h>
#include <va/va_vpp.h>
#include "../src/vaapi/vaon12_shared_input.h"

#include <cstdio>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
using Microsoft::WRL::ComPtr;
#ifdef D2_TEST_360P
constexpr UINT kWidth = 640;
constexpr UINT kHeight = 360;
#else
constexpr UINT kWidth = 1280;
constexpr UINT kHeight = 720;
#endif
constexpr UINT kAlignedHeight = (kHeight + 15) & ~15u;
constexpr UINT kFrames = 8;

void Check(HRESULT hr, const char* step) {
  if (FAILED(hr)) {
    std::fprintf(stderr, "%s: HRESULT 0x%08lx\n", step, static_cast<unsigned long>(hr));
    throw std::runtime_error(step);
  }
}

void CheckVa(VAStatus status, const char* step) {
  if (status != VA_STATUS_SUCCESS) {
    std::fprintf(stderr, "%s: VAStatus %d (%s)\n", step, status, vaErrorStr(status));
    throw std::runtime_error(step);
  }
}

struct Producer {
  ComPtr<ID3D11Device> device;
  ComPtr<ID3D11DeviceContext> context;

  explicit Producer(IDXGIAdapter1* adapter) {
    Check(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                           D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                           nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context),
          "D3D11CreateDevice");
  }
};

// Generate a changing picture using only GPU render/VideoProcessor commands.
// No CPU pixel buffer, staging texture or texture Map is involved.
struct Pattern {
  ComPtr<ID3D11Texture2D> rgb, nv12;
  ComPtr<ID3D11RenderTargetView> rgb_view;
  ComPtr<ID3D11VideoContext1> video_context;
  ComPtr<ID3D11VideoProcessor> processor;
  ComPtr<ID3D11VideoProcessorInputView> input;
  ComPtr<ID3D11VideoProcessorOutputView> output;

  explicit Pattern(Producer& shared) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = kWidth;
    desc.Height = kHeight;
    desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_RENDER_TARGET;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    Check(shared.device->CreateTexture2D(&desc, nullptr, &rgb), "Pattern BGRA texture");
    Check(shared.device->CreateRenderTargetView(rgb.Get(), nullptr, &rgb_view), "Pattern render target");
    desc.Format = DXGI_FORMAT_NV12;
    Check(shared.device->CreateTexture2D(&desc, nullptr, &nv12), "Pattern NV12 texture");
    ComPtr<ID3D11VideoDevice> video;
    Check(shared.device.As(&video), "ID3D11VideoDevice");
    Check(shared.context.As(&video_context), "ID3D11VideoContext1");
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC content{};
    content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
    content.InputFrameRate = content.OutputFrameRate = {60, 1};
    content.InputWidth = content.OutputWidth = kWidth;
    content.InputHeight = content.OutputHeight = kHeight;
    content.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
    ComPtr<ID3D11VideoProcessorEnumerator> enumerator;
    Check(video->CreateVideoProcessorEnumerator(&content, &enumerator), "Pattern video enumerator");
    Check(video->CreateVideoProcessor(enumerator.Get(), 0, &processor), "Pattern video processor");
    D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC in{};
    in.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
    Check(video->CreateVideoProcessorInputView(rgb.Get(), enumerator.Get(), &in, &input), "Pattern input view");
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC out{};
    out.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
    Check(video->CreateVideoProcessorOutputView(nv12.Get(), enumerator.Get(), &out, &output), "Pattern output view");
    const RECT rect{0, 0, kWidth, kHeight};
    video_context->VideoProcessorSetStreamColorSpace1(processor.Get(), 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
    video_context->VideoProcessorSetOutputColorSpace1(processor.Get(), DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
    video_context->VideoProcessorSetStreamFrameFormat(processor.Get(), 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
    video_context->VideoProcessorSetStreamAutoProcessingMode(processor.Get(), 0, FALSE);
    video_context->VideoProcessorSetStreamSourceRect(processor.Get(), 0, TRUE, &rect);
    video_context->VideoProcessorSetStreamDestRect(processor.Get(), 0, TRUE, &rect);
    video_context->VideoProcessorSetOutputTargetRect(processor.Get(), TRUE, &rect);
  }

  void Produce(Producer& shared, UINT frame) {
    const float dark_blue[]{0.10f, 0.20f, 0.70f, 1.0f};
    const float bright_yellow[]{0.90f, 0.80f, 0.10f, 1.0f};
    const float* color = frame % 2 == 0 ? dark_blue : bright_yellow;
    shared.context->ClearRenderTargetView(rgb_view.Get(), color);
    D3D11_VIDEO_PROCESSOR_STREAM stream{};
    stream.Enable = TRUE;
    stream.pInputSurface = input.Get();
    Check(video_context->VideoProcessorBlt(processor.Get(), output.Get(), frame, 1, &stream), "Pattern GPU conversion");

  }
};

struct Encoder {
  VADisplay display = nullptr;
  VAConfigID config = VA_INVALID_ID;
  VAContextID context = VA_INVALID_ID;
  VASurfaceID source = VA_INVALID_SURFACE, recon = VA_INVALID_SURFACE;
  std::unique_ptr<livekit_ffi::Vaon12SharedInput> shared_input;
  VABufferID coded = VA_INVALID_ID;
  std::vector<VABufferID> parameters;

  ~Encoder() {
    if (!display) return;
    for (auto id : parameters) {
      if (id != VA_INVALID_ID) vaDestroyBuffer(display, id);
    }
    if (coded != VA_INVALID_ID) vaDestroyBuffer(display, coded);
    if (context != VA_INVALID_ID) vaDestroyContext(display, context);
    if (recon != VA_INVALID_SURFACE) vaDestroySurfaces(display, &recon, 1);
    shared_input.reset();
    if (config != VA_INVALID_ID) vaDestroyConfig(display, config);
    vaTerminate(display);
  }

  void Open(const LUID& luid) {
    display = vaGetDisplayWin32(&luid);
    if (!display) throw std::runtime_error("vaGetDisplayWin32");
    int major = 0, minor = 0;
    CheckVa(vaInitialize(display, &major, &minor), "vaInitialize");
    const char* vendor = vaQueryVendorString(display);
    std::cout << "VA " << major << '.' << minor << ' ' << (vendor ? vendor : "unknown") << '\n';
  }

  bool ConfigureH264() {
    for (auto profile : {VAProfileH264Main, VAProfileH264High, VAProfileH264ConstrainedBaseline}) {
      const int max_entries = vaMaxNumEntrypoints(display);
      if (max_entries <= 0) throw std::runtime_error("vaMaxNumEntrypoints");
      std::vector<VAEntrypoint> entries(max_entries);
      int count = 0;
      if (vaQueryConfigEntrypoints(display, profile, entries.data(), &count) != VA_STATUS_SUCCESS) continue;
      for (int i = 0; i < count; ++i) {
        const auto entry = entries[i];
        if (entry != VAEntrypointEncSlice && entry != VAEntrypointEncSliceLP) continue;
        VAConfigAttrib attrs[] = {{VAConfigAttribRTFormat, 0}, {VAConfigAttribRateControl, 0}};
        CheckVa(vaGetConfigAttributes(display, profile, entry, attrs, 2), "H264 encode attributes");
        std::cout << "H264 profile=" << profile << " entrypoint=" << entry
                  << " rate_control=0x" << std::hex << attrs[1].value << std::dec << '\n';
        if (attrs[0].value == VA_ATTRIB_NOT_SUPPORTED || !(attrs[0].value & VA_RT_FORMAT_YUV420) ||
            attrs[1].value == VA_ATTRIB_NOT_SUPPORTED || !(attrs[1].value & VA_RC_CQP)) continue;
        attrs[0].value = VA_RT_FORMAT_YUV420;
        attrs[1].value = VA_RC_CQP;
        CheckVa(vaCreateConfig(display, profile, entry, attrs, 2, &config), "H264 CQP config");
        return true;
      }
    }
    return false;
  }

  void Import(const LUID& luid) {
    shared_input = std::make_unique<livekit_ffi::Vaon12SharedInput>();
    std::string error;
    if (!shared_input->Open(display, luid, kWidth, kAlignedHeight, error)) throw std::runtime_error(error);
    source = shared_input->surface();
    std::cout << "VAOn12 imported shared NV12 surface\n";
    CheckVa(vaCreateSurfaces(display, VA_RT_FORMAT_YUV420, kWidth, kAlignedHeight, &recon, 1, nullptr, 0),
            "VAOn12 output surface");
  }

  void RejectForeignAdapter(IDXGIFactory1* factory, UINT own_index) {
    for (UINT index = 0;; ++index) {
      ComPtr<IDXGIAdapter1> adapter;
      const HRESULT hr = factory->EnumAdapters1(index, &adapter);
      if (hr == DXGI_ERROR_NOT_FOUND) return;
      Check(hr, "Enumerate secondary adapter");
      DXGI_ADAPTER_DESC1 desc{};
      Check(adapter->GetDesc1(&desc), "Secondary adapter description");
      if (index == own_index || desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
      Producer foreign(adapter.Get());
      Pattern pattern(foreign);
      std::string error;
      if (shared_input->Copy(pattern.nv12.Get(), error) || error != "capture and VAOn12 adapters differ")
        throw std::runtime_error("Foreign adapter was not rejected before copy: " + error);
      std::cout << "Foreign adapter rejected before copying\n";
      return;
    }
  }

  void Copy(ID3D11Texture2D* texture) {
    std::string error;
    if (!shared_input->Copy(texture, error)) throw std::runtime_error(error);
  }
  void InitH264() {
    VASurfaceID targets[]{source, recon};
    CheckVa(vaCreateContext(display, config, kWidth, kAlignedHeight, VA_PROGRESSIVE, targets, 2, &context), "VA encode context");
    CheckVa(vaCreateBuffer(display, context, VAEncCodedBufferType, kWidth * kAlignedHeight * 2, 1, nullptr, &coded),
            "VA coded buffer");
  }

  template <class T> void Submit(VABufferType type, T& value) {
    VABufferID id = VA_INVALID_ID;
    CheckVa(vaCreateBuffer(display, context, type, sizeof(T), 1, &value, &id), "VA parameter buffer");
    parameters.push_back(id);
    CheckVa(vaRenderPicture(display, context, &id, 1), "vaRenderPicture");
  }

  void SyncAndReleaseParameters(VASurfaceID surface) {
    auto sync = vaSyncSurface2(display, surface, 5000000000ULL);
    if (sync == VA_STATUS_ERROR_UNIMPLEMENTED) sync = vaSyncSurface(display, surface);
    CheckVa(sync, "VA surface completion");
    for (auto& id : parameters) {
      CheckVa(vaDestroyBuffer(display, id), "VA destroy parameter");
      id = VA_INVALID_ID;
    }
    parameters.clear();
  }

  // On GPUs without H264 encode, also test that the imported texture can be
  // consumed by the VA video processor. This is partial validation only.
  void InitVideoProcessing() {
    CheckVa(vaCreateConfig(display, VAProfileNone, VAEntrypointVideoProc,
                          nullptr, 0, &config), "VA video processing config");
    CheckVa(vaCreateContext(display, config, kWidth, kAlignedHeight, VA_PROGRESSIVE,
                          &recon, 1, &context), "VA video processing context");
  }

  void ProcessVideo() {
    VAProcPipelineParameterBuffer pipeline{};
    pipeline.surface = source;
    pipeline.surface_color_standard = VAProcColorStandardBT709;
    pipeline.output_color_standard = VAProcColorStandardBT709;
    CheckVa(vaBeginPicture(display, context, recon), "VA video processing begin");
    Submit(VAProcPipelineParameterBufferType, pipeline);
    CheckVa(vaEndPicture(display, context), "VA video processing end");
    SyncAndReleaseParameters(recon);
  }

  void Encode(UINT frame, std::ostream& out) {
    VAEncSequenceParameterBufferH264 seq{};
    seq.level_idc = 41;
    seq.intra_period = seq.intra_idr_period = seq.ip_period = 1;
    seq.max_num_ref_frames = 1;
    seq.picture_width_in_mbs = kWidth / 16;
    seq.picture_height_in_mbs = kAlignedHeight / 16;
    if (kHeight != kAlignedHeight) {
      seq.frame_cropping_flag = 1;
      seq.frame_crop_bottom_offset = (kAlignedHeight - kHeight) / 2;
    }
    seq.seq_fields.bits.chroma_format_idc = 1;
    seq.seq_fields.bits.frame_mbs_only_flag = 1;
    seq.seq_fields.bits.direct_8x8_inference_flag = 1;
    VAEncPictureParameterBufferH264 pic{};
    pic.CurrPic.picture_id = recon;
    pic.coded_buf = coded;
    pic.pic_init_qp = 24;
    pic.pic_fields.bits.idr_pic_flag = 1;
    pic.pic_fields.bits.reference_pic_flag = 1;
    pic.pic_fields.bits.deblocking_filter_control_present_flag = 1;
    auto invalidate = [](VAPictureH264& ref) {
      ref.picture_id = VA_INVALID_SURFACE;
      ref.flags = VA_PICTURE_H264_INVALID;
    };
    for (auto& ref : pic.ReferenceFrames) invalidate(ref);
    VAEncSliceParameterBufferH264 slice{};
    slice.num_macroblocks = (kWidth / 16) * (kAlignedHeight / 16);
    slice.macroblock_info = VA_INVALID_ID;
    slice.slice_type = 2;  // I slice; each frame is an independent IDR.
    slice.idr_pic_id = frame % 2;
    for (auto& ref : slice.RefPicList0) invalidate(ref);
    for (auto& ref : slice.RefPicList1) invalidate(ref);
    CheckVa(vaBeginPicture(display, context, source), "vaBeginPicture imported surface");
    Submit(VAEncSequenceParameterBufferType, seq);
    Submit(VAEncPictureParameterBufferType, pic);
    Submit(VAEncSliceParameterBufferType, slice);
    CheckVa(vaEndPicture(display, context), "vaEndPicture");
    // No producer write until the consumer has finished reading the surface.
    SyncAndReleaseParameters(source);
    // Only compressed H.264 bytes cross to the CPU, as for network output.
    void* mapped = nullptr;
    CheckVa(vaMapBuffer(display, coded, &mapped), "VA map coded bitstream");
    size_t bytes = 0;
    bool valid = true;
    for (auto* segment = static_cast<VACodedBufferSegment*>(mapped); segment;
         segment = static_cast<VACodedBufferSegment*>(segment->next)) {
      if (!segment->buf || segment->status & (VA_CODED_BUF_STATUS_BAD_BITSTREAM | VA_CODED_BUF_STATUS_FRAME_SIZE_OVERFLOW | VA_CODED_BUF_STATUS_SLICE_OVERFLOW_MASK)) {
        valid = false;
        break;
      }
      out.write(static_cast<const char*>(segment->buf), segment->size);
      bytes += segment->size;
    }
    CheckVa(vaUnmapBuffer(display, coded), "VA unmap coded bitstream");
    if (!valid || !bytes || !out.good()) throw std::runtime_error("Invalid H264 output");
    std::cout << "Frame " << frame << " H264 bytes=" << bytes << '\n';
  }
};
}  // namespace

int main(int argc, char** argv) {
  if (argc != 2) {
    std::cerr << "Usage: vaon12-interop <output-file-prefix>\n";
    return 2;
  }
  // DLLs are placed beside this executable, as in the desktop package.
  SetEnvironmentVariableA("LIBVA_DRIVER_NAME", "vaon12");
  wchar_t executable[MAX_PATH]{};
  const DWORD len = GetModuleFileNameW(nullptr, executable, MAX_PATH);
  if (!len || len >= MAX_PATH) return 2;
  std::wstring directory(executable, len);
  directory.resize(directory.find_last_of(L"\\/"));
  if (!SetEnvironmentVariableW(L"LIBVA_DRIVERS_PATH", directory.c_str())) return 2;
  ComPtr<IDXGIFactory1> factory;
  if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return 2;
  int passed = 0, failed = 0, skipped = 0;
  for (UINT i = 0;; ++i) {
    ComPtr<IDXGIAdapter1> adapter;
    const HRESULT hr = factory->EnumAdapters1(i, &adapter);
    if (hr == DXGI_ERROR_NOT_FOUND) break;
    if (FAILED(hr)) return 2;
    DXGI_ADAPTER_DESC1 desc{};
    if (FAILED(adapter->GetDesc1(&desc))) return 2;
    if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
    std::printf("\nAdapter %u: %ls\n", i, desc.Description);
    std::printf("LUID=%08lx:%08lx\n", static_cast<unsigned long>(static_cast<DWORD>(desc.AdapterLuid.HighPart)),
                static_cast<unsigned long>(desc.AdapterLuid.LowPart));
    try {
      Producer shared(adapter.Get());
      Pattern pattern(shared);
      Encoder encoder;
      encoder.Open(desc.AdapterLuid);
      encoder.Import(desc.AdapterLuid);
      encoder.RejectForeignAdapter(factory.Get(), i);
      if (!encoder.ConfigureH264()) {
        encoder.InitVideoProcessing();
        for (UINT frame = 0; frame < kFrames; ++frame) {
          pattern.Produce(shared, frame);
          encoder.Copy(pattern.nv12.Get());
          encoder.ProcessVideo();
        }
        std::cout << "PARTIAL: " << kFrames << " GPU frames processed by VAOn12; no H264 CQP profile/entrypoint\n";
        ++skipped;
        continue;
      }
      encoder.InitH264();
      const std::string path = std::string(argv[1]) + "-" + std::to_string(i) + ".h264";
      std::ofstream output(path, std::ios::binary);
      if (!output) throw std::runtime_error("Open output file");
      for (UINT frame = 0; frame < kFrames; ++frame) {
        pattern.Produce(shared, frame);
        encoder.Copy(pattern.nv12.Get());
        encoder.Encode(frame, output);
      }
      output.close();
      if (!output) throw std::runtime_error("Close output file");
      std::cout << "PASS: " << kFrames << " GPU frames encoded to " << path << '\n';
      ++passed;
    } catch (const std::exception& error) {
      std::cerr << "FAIL: " << error.what() << '\n';
      ++failed;
    }
  }
  std::cout << "Adapters passed=" << passed << " failed=" << failed << " skipped=" << skipped << '\n';
  return failed ? 1 : (passed ? 0 : 77);
}
