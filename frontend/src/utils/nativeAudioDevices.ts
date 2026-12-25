/**
 * Microphone and speaker availability of the native engine, from its
 * `audio_device_changed` events and `get_status` (protocol 2).
 *
 * A computer without a microphone (or whose capture fails to open) joins the call
 * listen-only: the engine keeps retrying and reports `reopened` when one appears.
 */

/** `ok`: open. `missing`: no device opens at all. `lost`: the device went away or the picked one is missing. */
export type NativeDeviceAvailability = 'ok' | 'missing' | 'lost';

export interface NativeAudioDevices {
  input: NativeDeviceAvailability;
  output: NativeDeviceAvailability;
}

export const NATIVE_DEVICES_OK: NativeAudioDevices = { input: 'ok', output: 'ok' };

/** Applies one `audio_device_changed` event (`kind`, `state`); unknown values change nothing. */
export function applyNativeDeviceEvent(
  prev: NativeAudioDevices,
  data: { kind?: unknown; state?: unknown },
): NativeAudioDevices {
  const kind = data.kind === 'input' || data.kind === 'output' ? data.kind : null;
  if (!kind) return prev;
  let next: NativeDeviceAvailability;
  switch (data.state) {
    case 'unavailable':
      next = 'missing';
      break;
    case 'lost':
      next = 'lost';
      break;
    case 'opened':
    case 'reopened':
    case 'switched':
      next = 'ok';
      break;
    default:
      return prev;
  }
  return prev[kind] === next ? prev : { ...prev, [kind]: next };
}

/**
 * Applies a full engine status. Older engines (protocol < 2) omit the fields: then
 * the current value stays. A `false` keeps a more precise `lost` already known.
 */
export function applyNativeDeviceStatus(
  prev: NativeAudioDevices,
  status: { mic_available?: unknown; output_available?: unknown },
): NativeAudioDevices {
  const pick = (current: NativeDeviceAvailability, value: unknown): NativeDeviceAvailability => {
    if (value === true) return 'ok';
    if (value === false) return current === 'ok' ? 'missing' : current;
    return current;
  };
  const input = pick(prev.input, status.mic_available);
  const output = pick(prev.output, status.output_available);
  return input === prev.input && output === prev.output ? prev : { input, output };
}

/** Short status line under the channel name, or `null` when both devices work. */
export function nativeDeviceStatusLabel(devices: NativeAudioDevices): string | null {
  if (devices.input === 'missing') return 'Solo escuchando: sin micrófono';
  if (devices.input === 'lost') return 'Esperando el micrófono';
  if (devices.output !== 'ok') return 'Sin salida de audio';
  return null;
}

/** Non-blocking notice texts, one per affected device. */
export function nativeDeviceNotices(devices: NativeAudioDevices): string[] {
  const notices: string[] = [];
  if (devices.input === 'missing') {
    notices.push(
      'No hay micrófono: estás solo escuchando. Conecta uno o elige otro en Ajustes › Audio y se activará solo.',
    );
  } else if (devices.input === 'lost') {
    notices.push('Micrófono sin conexión. Vuelve a conectarlo o elige otro en Ajustes › Audio.');
  }
  if (devices.output !== 'ok') {
    notices.push(
      'No hay salida de audio: no oirás la sala hasta que conectes altavoces o auriculares, o elijas otra salida en Ajustes › Audio.',
    );
  }
  return notices;
}
