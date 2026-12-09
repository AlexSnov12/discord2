/**
 * Audio device lists for Settings › Audio. "Predeterminado del sistema" is always the first
 * option (empty id), so the lists below only hold real, distinct devices.
 */
export interface DeviceOption {
  id: string;
  label: string;
}

export interface NativeDeviceLike {
  id: string;
  name: string;
  is_default?: boolean;
}

/** Chrome's pseudo-devices that just mirror the system default. */
const BROWSER_PSEUDO_IDS = new Set(['default', 'communications']);

/**
 * Browser devices of one kind (`enumerateDevices`), without the "default"/"communications"
 * aliases, de-duplicated (same physical device by `groupId` + label) and with readable
 * fallbacks when the browser hides labels (no microphone permission yet).
 */
export function cleanBrowserDevices(
  devices: readonly Pick<MediaDeviceInfo, 'deviceId' | 'kind' | 'label' | 'groupId'>[],
  kind: MediaDeviceKind,
  fallback: string,
): DeviceOption[] {
  const seen = new Set<string>();
  const out: DeviceOption[] = [];
  for (const d of devices) {
    if (d.kind !== kind || !d.deviceId || BROWSER_PSEUDO_IDS.has(d.deviceId)) continue;
    const label = d.label.trim();
    const key = label ? `${d.groupId}|${label}` : d.deviceId;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: d.deviceId, label: label || `${fallback} ${out.length + 1}` });
  }
  return out;
}

/** Native engine devices (already cleaned by the engine), marking the system default. */
export function nativeDeviceOptions(devices: readonly NativeDeviceLike[]): DeviceOption[] {
  const seen = new Set<string>();
  return devices
    .filter((d) => d.id && !seen.has(d.id) && seen.add(d.id))
    .map((d) => ({ id: d.id, label: d.is_default ? `${d.name} (predeterminado)` : d.name }));
}

/**
 * A saved device id that is no longer offered (unplugged device, or an old raw ALSA name from
 * before the clean list) falls back to the system default (empty id).
 */
export function resolveSavedDevice(savedId: string, options: readonly DeviceOption[]): string {
  if (!savedId) return '';
  // An empty list means the enumeration failed or is not allowed yet: keep the choice.
  if (options.length === 0) return savedId;
  return options.some((o) => o.id === savedId) ? savedId : '';
}
