// Windows-only teardown regression, using the real NvEncoder implementation
// with a fake NVENC API. No GPU or NVIDIA session is needed. Manual test: it is
// not part of the cargo build nor of any CI job (see tests/README.md).
// Checks must run in every build: never put side effects inside assert().
#undef NDEBUG
#define NVENC_TEARDOWN_STANDALONE_TEST
#include <winsock2.h>
#include <windows.h>
#include <algorithm>
#include <atomic>
#include <cassert>
#include <thread>
#include <vector>

#include "nvEncodeAPI.h"

namespace {
std::vector<HANDLE> events;
std::thread eos_worker;
bool eos_sent = false;
std::atomic<bool> eos_finished{false};
bool fail_destroy_once = false;
int sessions = 0;
int destroy_calls = 0;

NVENCSTATUS NVENCAPI Open(NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS*, void** encoder) {
  ++sessions;
  *encoder = reinterpret_cast<void*>(1);
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI Initialize(void*, NV_ENC_INITIALIZE_PARAMS*) {
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI RegisterEvent(void*, NV_ENC_EVENT_PARAMS* params) {
  events.push_back(params->completionEvent);
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI UnregisterEvent(void*, NV_ENC_EVENT_PARAMS* params) {
  // The asynchronous EOS worker must be finished before events are closed.
  assert(eos_finished);
  if (eos_worker.joinable()) eos_worker.join();
  auto it = std::find(events.begin(), events.end(), params->completionEvent);
  assert(it != events.end());
  events.erase(it);
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI Encode(void*, NV_ENC_PIC_PARAMS* params) {
  assert(params->encodePicFlags == NV_ENC_PIC_FLAG_EOS);
  assert(!eos_sent);
  eos_sent = true;
  if (params->completionEvent) {
    // A one-slot encoder needs two distinct events: frame output and EOS.
    assert(events.size() == 2 && events.back() == params->completionEvent);
    HANDLE event = params->completionEvent;
    eos_worker = std::thread([event] {
      Sleep(30);
      eos_finished = true;
      const BOOL signalled = SetEvent(event);
      assert(signalled);
    });
  } else {
    eos_finished = true;
  }
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI CreateBitstream(void*, NV_ENC_CREATE_BITSTREAM_BUFFER* params) {
  params->bitstreamBuffer = reinterpret_cast<void*>(2);
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI DestroyBitstream(void*, NV_ENC_OUTPUT_PTR) {
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI Destroy(void* encoder) {
  assert(encoder == reinterpret_cast<void*>(1));
  assert(events.empty());
  ++destroy_calls;
  if (fail_destroy_once) {
    fail_destroy_once = false;
    return NV_ENC_ERR_GENERIC;
  }
  --sessions;
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI Version(uint32_t* version) {
  *version = (NVENCAPI_MAJOR_VERSION << 4) | NVENCAPI_MINOR_VERSION;
  return NV_ENC_SUCCESS;
}
NVENCSTATUS NVENCAPI CreateApi(NV_ENCODE_API_FUNCTION_LIST* api) {
  api->nvEncOpenEncodeSessionEx = Open;
  api->nvEncInitializeEncoder = Initialize;
  api->nvEncRegisterAsyncEvent = RegisterEvent;
  api->nvEncUnregisterAsyncEvent = UnregisterEvent;
  api->nvEncEncodePicture = Encode;
  api->nvEncCreateBitstreamBuffer = CreateBitstream;
  api->nvEncDestroyBitstreamBuffer = DestroyBitstream;
  api->nvEncDestroyEncoder = Destroy;
  return NV_ENC_SUCCESS;
}
HMODULE FakeLoadLibraryExW(LPCWSTR, HANDLE, DWORD) {
  return reinterpret_cast<HMODULE>(1);
}
FARPROC FakeGetProcAddress(HMODULE, LPCSTR name) {
  if (strcmp(name, "NvEncodeAPIGetMaxSupportedVersion") == 0)
    return reinterpret_cast<FARPROC>(Version);
  if (strcmp(name, "NvEncodeAPICreateInstance") == 0)
    return reinterpret_cast<FARPROC>(CreateApi);
  return nullptr;
}
BOOL FakeFreeLibrary(HMODULE) { return TRUE; }
}  // namespace

#define LoadLibraryExW FakeLoadLibraryExW
#define GetProcAddress FakeGetProcAddress
#define FreeLibrary FakeFreeLibrary
#include "NvEncoder/NvEncoder.cpp"
#undef LoadLibraryExW
#undef GetProcAddress
#undef FreeLibrary

class TestEncoder final : public NvEncoder {
 public:
  TestEncoder() : NvEncoder(NV_ENC_DEVICE_TYPE_DIRECTX, nullptr, 1280, 720,
                            NV_ENC_BUFFER_FORMAT_NV12, 0, false) {}
 private:
  void AllocateInputBuffers(int32_t) override {}
  void ReleaseInputBuffers() override { UnregisterInputResources(); }
};

int main() {
  for (bool async : {false, true}) {
    for (int i = 0; i < 10; ++i) {
      eos_sent = false;
      eos_finished = false;
      fail_destroy_once = true;
      const int before = destroy_calls;
      TestEncoder encoder;
      NV_ENC_CONFIG config = {NV_ENC_CONFIG_VER};
      config.frameIntervalP = 1;
      NV_ENC_INITIALIZE_PARAMS params = {NV_ENC_INITIALIZE_PARAMS_VER};
      params.encodeGUID = NV_ENC_CODEC_H264_GUID;
      params.encodeWidth = params.maxEncodeWidth = 1280;
      params.encodeHeight = params.maxEncodeHeight = 720;
      params.enableEncodeAsync = async;
      params.encodeConfig = &config;
      encoder.CreateEncoder(&params);
      const bool closed = encoder.DestroyEncoder();
      assert(closed);
      assert(eos_sent && sessions == 0 && events.empty());
      assert(destroy_calls == before + 2);
      const bool closed_again = encoder.DestroyEncoder();  // idempotent
      assert(closed_again);
      assert(destroy_calls == before + 2);
    }
  }
}
