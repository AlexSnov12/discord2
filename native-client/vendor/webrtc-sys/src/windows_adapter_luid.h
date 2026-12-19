#pragma once

#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <optional>
#include <sstream>
#include <string>
#include <vector>

namespace livekit_ffi {

inline std::vector<LUID> CandidateAdapters() {
  const char* name = "DISCORD2_VAAPI_ADAPTER_LUIDS";
  const DWORD length = GetEnvironmentVariableA(name, nullptr, 0);
  if (!length) return {};
  std::string value(length, '\0');
  const DWORD read = GetEnvironmentVariableA(name, value.data(), length);
  if (!read || read >= length) return {};
  value.resize(read);
  std::istringstream stream(value);
  std::vector<LUID> out;
  std::string item;
  while (std::getline(stream, item, ',')) {
    if (item.size() != 17 || item[8] != ':') continue;
    char* end = nullptr;
    const auto high = std::strtoul(item.c_str(), &end, 16);
    if (end != item.c_str() + 8) continue;
    const auto low = std::strtoul(item.c_str() + 9, &end, 16);
    if (end != item.c_str() + 17) continue;
    out.push_back(LUID{static_cast<DWORD>(low), static_cast<LONG>(high)});
  }
  return out;
}

inline bool SameAdapter(const LUID& a, const LUID& b) {
  return a.HighPart == b.HighPart && a.LowPart == b.LowPart;
}

// Communicate actual probe results to the Rust WGC session, using the Win32
// environment rather than the C runtime's potentially stale environment copy.
inline void ReportAdapterLuid(const char* name, const std::optional<LUID>& luid) {
  if (!luid) {
    SetEnvironmentVariableA(name, nullptr);
    return;
  }
  char value[18];
  std::snprintf(value, sizeof(value), "%08lx:%08lx",
                static_cast<unsigned long>(luid->HighPart),
                static_cast<unsigned long>(luid->LowPart));
  SetEnvironmentVariableA(name, value);
}

}  // namespace livekit_ffi
