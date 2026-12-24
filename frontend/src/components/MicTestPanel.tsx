import { useEffect, useRef, useState } from 'react';
import { Circle, Play, Square } from 'lucide-react';
import { browserNoiseSuppression, voiceCleanerOptions, type AudioSettings } from '../utils/audioSettings.js';
import { loadRnnoiseWasm, micInputGain } from '../utils/micProcessor.js';
import {
  GOOD_ZONE_DB,
  MIC_TEST_SECONDS,
  applyGain,
  cleanRecording,
  meterPosition,
  playSamples,
  recordStream,
} from '../utils/micTest.js';

type Phase = 'idle' | 'recording' | 'processing' | 'ready' | 'playing';
type Version = 'raw' | 'clean';

/** Spoken advice from the loudest peak of the take. */
function levelAdvice(peak: number): string {
  const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  if (db < GOOD_ZONE_DB.min) return 'Te oyes bajo: acércate al micro o sube la ganancia de entrada.';
  if (db > GOOD_ZONE_DB.max) return 'Llegas al tope: aléjate un poco del micro o baja la ganancia de entrada.';
  return 'Buen nivel.';
}

/**
 * Ajustes › Audio › «Escúchate» (browser and Android): records 5 s and plays them back without
 * cleaning or cleaned with the settings on screen (not yet applied), to compare. Uses the draft
 * settings, so you can try an intensity before applying it.
 */
export function MicTestPanel({ settings }: { settings: AudioSettings }) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [take, setTake] = useState<{ raw: Float32Array<ArrayBuffer>; clean: Float32Array<ArrayBuffer> | null; peak: number } | null>(null);
  const [version, setVersion] = useState<Version>('clean');
  const abortRef = useRef<AbortController | null>(null);
  const stopPlayRef = useRef<(() => void) | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(
    () => () => {
      abortRef.current?.abort();
      stopPlayRef.current?.();
    },
    [],
  );

  // The cleaned copy follows the intensity / gate chosen on screen.
  const cleanerKey = `${settings.rnnoiseEnabled}|${settings.noiseIntensity}|${settings.voiceGate}|${settings.voiceGateCrowded}`;
  useEffect(() => {
    if (!take) return;
    let current = true;
    const s = settingsRef.current;
    if (!s.rnnoiseEnabled || s.stereoMusicMode) {
      setTake((t) => (t ? { ...t, clean: null } : t));
      return;
    }
    void loadRnnoiseWasm()
      .then((wasm) => cleanRecording(take.raw, wasm, voiceCleanerOptions(s)))
      .then((clean) => current && setTake((t) => (t && t.raw === take.raw ? { ...t, clean } : t)))
      .catch(() => current && setError('No se pudo aplicar la supresión de ruido a la prueba.'));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [take?.raw, cleanerKey]);

  const record = async () => {
    setError(null);
    stopPlayRef.current?.();
    const s = settingsRef.current;
    let stream: MediaStream | null = null;
    const abort = new AbortController();
    abortRef.current = abort;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(s.inputDeviceId ? { deviceId: { exact: s.inputDeviceId } } : {}),
          echoCancellation: s.echoCancellation && !s.stereoMusicMode,
          noiseSuppression: browserNoiseSuppression(s) && !s.stereoMusicMode,
          autoGainControl: s.autoGainControl && !s.stereoMusicMode,
          channelCount: 1,
        },
      });
      setPhase('recording');
      const { raw, peak } = await recordStream(stream, MIC_TEST_SECONDS, setLevel, abort.signal);
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
      setPhase('processing');
      applyGain(raw, micInputGain());
      setTake({ raw, clean: null, peak: Math.min(1, peak * micInputGain()) });
      setVersion(s.rnnoiseEnabled && !s.stereoMusicMode ? 'clean' : 'raw');
      setPhase('ready');
    } catch (err) {
      setPhase(take ? 'ready' : 'idle');
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError('No se pudo grabar el micrófono. Revisa el permiso y el dispositivo elegido.');
      }
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
      abortRef.current = null;
    }
  };

  const play = (which: Version) => {
    if (!take) return;
    const samples = which === 'clean' && take.clean ? take.clean : take.raw;
    stopPlayRef.current?.();
    setVersion(which);
    setPhase('playing');
    const p = playSamples(samples, settingsRef.current.outputDeviceId);
    stopPlayRef.current = p.stop;
    void p.done.then(() => {
      if (stopPlayRef.current === p.stop) {
        stopPlayRef.current = null;
        setPhase('ready');
      }
    });
  };

  const busy = phase === 'recording' || phase === 'processing';
  const cleanAvailable = settings.rnnoiseEnabled && !settings.stereoMusicMode;
  const zoneLeft = meterPosition(10 ** (GOOD_ZONE_DB.min / 20));
  const zoneRight = meterPosition(10 ** (GOOD_ZONE_DB.max / 20));

  return (
    <fieldset className="listening-settings mic-test" aria-label="Prueba de micrófono">
      <div className="settings-toggle-row">
        <div>
          <strong>Escúchate</strong>
          <small>Graba {MIC_TEST_SECONDS} s y escucha cómo te oyen los demás, con y sin la supresión de ruido de arriba</small>
        </div>
        {phase === 'recording' ? (
          <button type="button" className="btn-ghost" onClick={() => abortRef.current?.abort()}>
            <Square size={14} aria-hidden="true" /> Parar
          </button>
        ) : (
          <button type="button" className="btn-ghost" onClick={() => void record()} disabled={busy}>
            <Circle size={14} aria-hidden="true" /> {take ? 'Grabar otra vez' : 'Grabar'}
          </button>
        )}
      </div>

      <div
        className="mic-meter mic-test-meter"
        role="meter"
        aria-label="Nivel de la prueba"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(meterPosition(level) * 100)}
      >
        <span className="mic-test-zone" style={{ left: `${zoneLeft * 100}%`, width: `${(zoneRight - zoneLeft) * 100}%` }} />
        <span className="mic-meter-fill" style={{ width: `${meterPosition(level) * 100}%` }} />
      </div>
      <small className="mixer-row-hint">
        {phase === 'recording'
          ? 'Habla con normalidad… La franja marca el nivel bueno.'
          : take
            ? levelAdvice(take.peak)
            : 'La franja marca el nivel bueno para hablar.'}
      </small>

      {take && (
        <div className="mic-test-play" role="group" aria-label="Escuchar la prueba">
          <button type="button" className={version === 'raw' ? 'btn-primary' : 'btn-ghost'} onClick={() => play('raw')} disabled={busy}>
            <Play size={14} aria-hidden="true" /> Sin limpiar
          </button>
          <button
            type="button"
            className={version === 'clean' ? 'btn-primary' : 'btn-ghost'}
            onClick={() => play('clean')}
            disabled={busy || !cleanAvailable || !take.clean}
            title={cleanAvailable ? undefined : 'Activa la supresión de ruido IA para comparar'}
          >
            <Play size={14} aria-hidden="true" /> Limpio
          </button>
          {phase === 'playing' && (
            <button type="button" className="btn-ghost" onClick={() => stopPlayRef.current?.()}>
              <Square size={14} aria-hidden="true" /> Parar
            </button>
          )}
        </div>
      )}
      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
    </fieldset>
  );
}
