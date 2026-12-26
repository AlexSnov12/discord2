import { Avatar } from './Avatar.js';
import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { Camera, Check, Copy, Layers, Link2, Mic, Radio, Trash2, User as UserIcon, Volume2, X } from 'lucide-react';
import { api } from '../api/client.js';
import type { User } from '../types/discord.js';
import type { AudioSettings } from '../utils/audioSettings.js';
import { ListeningSettingsPanel } from './ListeningSettingsPanel.js';
import {
  cleanBrowserDevices,
  nativeDeviceOptions,
  resolveSavedDevice,
  type DeviceOption,
} from '../utils/audioDevices.js';
import { isWindowsDesktop, nativeBridge } from '../utils/nativeBridge.js';
import { useModalDialog } from '../utils/useModalDialog.js';
import { feedback } from '../utils/feedback.js';
import { SoundSettingsPanel } from './SoundSettingsPanel.js';
import { BrandSettingsPanel } from './BrandSettingsPanel.js';
import { RingSoundPanel } from './RingSoundPanel.js';
import { MentionWordsPanel } from './MentionWordsPanel.js';
import { OverlaySettingsPanel, hasOverlayTab } from './OverlaySettingsPanel.js';
import { DiagnosticsNotice } from './DiagnosticsNotice.js';
import { VoiceHotkeysSettings } from './VoiceHotkeysSettings.js';
import { DesktopStartupSetting } from './DesktopStartupSetting.js';
import { MicTestPanel } from './MicTestPanel.js';
import { PasswordChangeForm } from './PasswordChangeForm.js';


interface ProfileSettingsModalProps {
  user: User;
  audioSettings: AudioSettings;
  onSaveAudioSettings: (next: AudioSettings) => void;
  onSave: (input: {
    username?: string;
    displayName?: string | null;
    avatarUrl?: string | null;
  }) => Promise<unknown>;
  onClose: () => void;
}

async function resizeImageToDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('No se pudo procesar la imagen');
  }
  const minSide = Math.min(bitmap.width, bitmap.height);
  const sx = (bitmap.width - minSide) / 2;
  const sy = (bitmap.height - minSide) / 2;
  ctx.drawImage(bitmap, sx, sy, minSide, minSide, 0, 0, size, size);
  bitmap.close?.();
  return canvas.toDataURL('image/webp', 0.82);
}

export function ProfileSettingsModal({
  user,
  audioSettings,
  onSaveAudioSettings,
  onSave,
  onClose,
}: ProfileSettingsModalProps) {
  const [tab, setTab] = useState<'profile' | 'audio' | 'sounds' | 'overlay' | 'server'>('profile');
  const showOverlayTab = hasOverlayTab();
  const { dialogRef, initialFocusRef } = useModalDialog(true, onClose);

  const [displayName, setDisplayName] = useState(user.displayName ?? '');
  const [username, setUsername] = useState(user.username);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(user.avatarUrl ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [draftAudio, setDraftAudio] = useState<AudioSettings>(audioSettings);
  const [audioInputs, setAudioInputs] = useState<DeviceOption[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<DeviceOption[]>([]);
  const [nativeAudio, setNativeAudio] = useState(false);

  const [inviteCode, setInviteCode] = useState<string | null>(null);
  const [inviteBaseUrl, setInviteBaseUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    if (user.role !== 'admin') return;
    let cancelled = false;
    void api
      .getInviteInfo()
      .then((res) => {
        if (cancelled) return;
        setInviteCode(res.inviteCode);
        setInviteBaseUrl(res.inviteBaseUrl ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [user.role]);

  useEffect(() => {
    if (tab !== 'audio') return;
    let cancelled = false;

    const loadBrowserDevices = async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (cancelled) return;
      applyLists(
        cleanBrowserDevices(devices, 'audioinput', 'Micrófono'),
        cleanBrowserDevices(devices, 'audiooutput', 'Salida'),
      );
    };

    // Windows waits for an explicitly selected microphone, even when enumeration fails.
    const applyLists = (inputs: DeviceOption[], outputs: DeviceOption[]) => {
      setAudioInputs(inputs);
      setAudioOutputs(outputs);
      setDraftAudio((prev) => ({
        ...prev,
        inputDeviceId: isWindowsDesktop() ? prev.inputDeviceId : resolveSavedDevice(prev.inputDeviceId, inputs),
        outputDeviceId: resolveSavedDevice(prev.outputDeviceId, outputs),
      }));
    };

    void (async () => {
      try {
        const native = await nativeBridge.connect();
        if (cancelled) return;
        if (native) {
          const devices = await nativeBridge.listDevices();
          if (cancelled) return;
          setNativeAudio(true);
          applyLists(nativeDeviceOptions(devices.inputs), nativeDeviceOptions(devices.outputs));
          return;
        }
      } catch {
        // Fall back to browser devices below.
      }
      if (cancelled) return;
      setNativeAudio(false);
      await loadBrowserDevices().catch(() => undefined);
    })();

    return () => {
      cancelled = true;
    };
  }, [tab]);

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    try {
      const resized = await resizeImageToDataUrl(file);
      setAvatarUrl(resized);
    } catch {
      setError('No se pudo leer esa imagen. Prueba con PNG, JPG o WebP.');
    }
  };

  const handleSubmitProfile = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const trimmedUser = username.trim();
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(trimmedUser)) {
      setError('El usuario debe tener entre 3 y 32 caracteres (letras, números, _ . -).');
      return;
    }

    setSaving(true);
    try {
      await onSave({
        username: trimmedUser,
        displayName: displayName.trim() || null,
        avatarUrl,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar el perfil');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAudio = (e: FormEvent) => {
    e.preventDefault();
    onSaveAudioSettings(draftAudio);
    onClose();
  };

  const inviteUrl =
    inviteCode && typeof window !== 'undefined'
      ? `${inviteBaseUrl ?? window.location.origin}/?invite=${encodeURIComponent(inviteCode)}`
      : '';

  const copyText = async (text: string, which: 'link' | 'code') => {
    if (!text || !navigator.clipboard?.writeText) return;
    const ok = await navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
    feedback(ok ? 'copy' : 'error');
    if (!ok) return;
    if (which === 'link') {
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } else {
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    }
  };


  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Configuración">
      <div className="modal-card" ref={dialogRef}>
        <header className="modal-header">
          <h3>Configuración</h3>
          <button
            ref={initialFocusRef}
            type="button"
            className="icon-btn-sm"
            onClick={onClose}
            aria-label="Cerrar"
          >
            <X size={16} />
          </button>
        </header>

        <div className="settings-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'profile'}
            className={`settings-tab ${tab === 'profile' ? 'active' : ''}`}
            onClick={() => setTab('profile')}
          >
            <UserIcon size={14} />
            Perfil
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'audio'}
            className={`settings-tab ${tab === 'audio' ? 'active' : ''}`}
            onClick={() => setTab('audio')}
          >
            <Mic size={14} />
            Audio y Voz
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sounds'}
            className={`settings-tab ${tab === 'sounds' ? 'active' : ''}`}
            onClick={() => setTab('sounds')}
          >
            <Volume2 size={14} />
            Sonidos
          </button>
          {showOverlayTab && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'overlay'}
              className={`settings-tab ${tab === 'overlay' ? 'active' : ''}`}
              onClick={() => setTab('overlay')}
            >
              <Layers size={14} />
              Overlay
            </button>
          )}
          {user.role === 'admin' && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'server'}
              className={`settings-tab ${tab === 'server' ? 'active' : ''}`}
              onClick={() => setTab('server')}
            >
              <Radio size={14} />
              Servidor
            </button>
          )}
        </div>

        {tab === 'profile' ? (
          <div className="modal-form">
            <form id="profile-form" className="modal-form" onSubmit={(e) => void handleSubmitProfile(e)}>
              <div className="profile-avatar-row">
                <Avatar src={avatarUrl} name={displayName.trim() || username.trim() || '?'} className="avatar-lg" />
                <div className="profile-avatar-actions">
                  <label className="btn-ghost btn-sm file-upload-btn">
                    <Camera size={14} />
                    Subir foto
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onChange={(e) => void handleFileChange(e)}
                      hidden
                    />
                  </label>
                  {avatarUrl && (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => setAvatarUrl(null)}
                    >
                      <Trash2 size={14} />
                      Quitar foto
                    </button>
                  )}
                </div>
              </div>

              <label className="field-label">
                Nombre visible
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ej. Alex"
                  maxLength={40}
                  disabled={saving}
                />
              </label>

              <label className="field-label">
                Usuario (para iniciar sesión)
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="tu_usuario"
                  maxLength={32}
                  disabled={saving}
                />
              </label>

              {user.role === 'admin' && inviteCode && (
                <div className="invite-admin-box">
                  <div className="invite-admin-title">
                    <Link2 size={14} />
                    <span>Invitar amigos (solo Admin)</span>
                  </div>
                  <div className="invite-copy-row">
                    <input type="text" readOnly value={inviteUrl} aria-label="Enlace de invitación" />
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => void copyText(inviteUrl, 'link')}
                    >
                      {copiedLink ? <Check size={14} /> : <Copy size={14} />}
                      {copiedLink ? 'Copiado' : 'Copiar enlace'}
                    </button>
                  </div>
                  <div className="invite-copy-row">
                    <input type="text" readOnly value={inviteCode} aria-label="Código de invitación" />
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => void copyText(inviteCode, 'code')}
                    >
                      {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                      {copiedCode ? 'Copiado' : 'Copiar código'}
                    </button>
                  </div>
                </div>
              )}

              {error && (
                <div className="alert-banner" role="alert">
                  {error}
                </div>
              )}
            </form>

            {/* Its own form (forms cannot nest); the profile actions stay last, tied by `form`. */}
            <PasswordChangeForm />

            <DesktopStartupSetting />

            <DiagnosticsNotice />

            <div className="modal-actions">
              <button type="button" className="btn-ghost" onClick={onClose} disabled={saving}>
                Cancelar
              </button>
              <button type="submit" form="profile-form" className="btn-primary" disabled={saving}>
                {saving ? 'Guardando...' : 'Guardar cambios'}
              </button>
            </div>
          </div>
        ) : tab === 'sounds' ? (
          <SoundSettingsPanel />
        ) : tab === 'overlay' && showOverlayTab ? (
          <OverlaySettingsPanel />
        ) : tab === 'server' && user.role === 'admin' ? (
          <>
            <BrandSettingsPanel />
            <MentionWordsPanel />
            <RingSoundPanel />
          </>
        ) : (
          <form className="modal-form" onSubmit={handleSaveAudio}>
            {nativeAudio && (
              <div className="warn-banner" role="status">
                Cliente nativo activo: el audio se procesa fuera del navegador con los
                dispositivos del sistema.
              </div>
            )}
            <label className="field-label">
              Micrófono (Entrada)
              <select
                value={draftAudio.inputDeviceId}
                onChange={(e) =>
                  setDraftAudio((prev) => ({ ...prev, inputDeviceId: e.target.value }))
                }
              >
                <option value="">Predeterminado del sistema</option>
                {isWindowsDesktop() && draftAudio.inputDeviceId &&
                  !audioInputs.some((d) => d.id === draftAudio.inputDeviceId) && (
                    <option value={draftAudio.inputDeviceId}>{draftAudio.inputDeviceId} (no disponible)</option>
                  )}
                {audioInputs.map((d, i) => (
                  <option key={d.id || i} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="field-label">
              Audífonos / Bocinas (Salida)
              <select
                value={draftAudio.outputDeviceId}
                onChange={(e) =>
                  setDraftAudio((prev) => ({ ...prev, outputDeviceId: e.target.value }))
                }
              >
                <option value="">Predeterminado del sistema</option>
                {audioOutputs.map((d, i) => (
                  <option key={d.id || i} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </select>
            </label>

            <ListeningSettingsPanel />

            <label className="settings-toggle-row">
              <div>
                <strong>Supresión de ruido IA</strong>
                <small>
                  {nativeAudio
                    ? 'Elimina ruido de fondo fuerte (teclado, clics, ventiladores, voces de fondo) en el cliente nativo'
                    : 'Elimina ruido de fondo (ventiladores, calle, zumbidos) en tu dispositivo con RNNoise. Sustituye a la supresión del navegador'}
                </small>
              </div>
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                checked={draftAudio.rnnoiseEnabled}
                onChange={(e) =>
                  setDraftAudio((prev) => ({ ...prev, rnnoiseEnabled: e.target.checked }))
                }
              />
            </label>

            {nativeAudio && (
              <label className="field-label">
                Modelo de IA
                <select
                  value={draftAudio.aiNoiseModel}
                  disabled={!draftAudio.rnnoiseEnabled || draftAudio.stereoMusicMode}
                  onChange={(e) =>
                    setDraftAudio((prev) => ({
                      ...prev,
                      aiNoiseModel: e.target.value === 'rnnoise' ? 'rnnoise' : 'deepfilter',
                    }))
                  }
                >
                  <option value="deepfilter">DeepFilterNet3: más limpio, +30 ms de retardo</option>
                  <option value="rnnoise">RNNoise: baja latencia (unos 20 ms menos) y ligero; limpia algo menos</option>
                </select>
              </label>
            )}
            <label className="field-label">
              Intensidad de la supresión
              <select
                value={draftAudio.noiseIntensity}
                disabled={!draftAudio.rnnoiseEnabled || draftAudio.stereoMusicMode}
                onChange={(e) =>
                  setDraftAudio((prev) => ({
                    ...prev,
                    noiseIntensity: e.target.value === 'suave' || e.target.value === 'fuerte' ? e.target.value : 'media',
                  }))
                }
              >
                <option value="suave">Suave: voz más natural, deja algo de fondo</option>
                <option value="media">Media: recomendada</option>
                <option value="fuerte">Fuerte: quita más ruido, la voz puede sonar más apagada</option>
              </select>
            </label>

            {!nativeAudio && (
              <label className="settings-toggle-row">
                <div>
                  <strong>Puerta de voz</strong>
                  <small>Baja el fondo que queda entre frases y se abre en cuanto hablas (con la supresión IA)</small>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  className="ui-switch"
                  checked={draftAudio.voiceGate}
                  disabled={!draftAudio.rnnoiseEnabled || draftAudio.stereoMusicMode}
                  onChange={(e) =>
                    setDraftAudio((prev) => ({ ...prev, voiceGate: e.target.checked }))
                  }
                />
              </label>
            )}

            {!nativeAudio && (
              <label className="settings-toggle-row">
                <div>
                  <strong>Sitio con gente</strong>
                  <small>
                    Puerta más estricta: solo se abre con una voz casi tan fuerte como la tuya. Úsalo con gente
                    hablando o la tele cerca; puede comerse el principio de alguna frase dicha en voz baja
                  </small>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  className="ui-switch"
                  checked={draftAudio.voiceGateCrowded}
                  disabled={!draftAudio.rnnoiseEnabled || !draftAudio.voiceGate || draftAudio.stereoMusicMode}
                  onChange={(e) =>
                    setDraftAudio((prev) => ({ ...prev, voiceGateCrowded: e.target.checked }))
                  }
                />
              </label>
            )}

            {!nativeAudio && <MicTestPanel settings={draftAudio} />}

            {nativeAudio && (
              <fieldset className="listening-settings" aria-label="Filtros de voz">

                <label className="settings-toggle-row">
                  <div>
                    <strong>Supresión de ruido estándar (WebRTC)</strong>
                    <small>Quita ruido constante (ventiladores, zumbidos). Si activas la supresión IA, este se apaga solo</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.noiseSuppression}
                    disabled={draftAudio.stereoMusicMode}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, noiseSuppression: e.target.checked }))
                    }
                  />
                </label>

                <label className="settings-toggle-row">
                  <div>
                    <strong>Filtro de graves (paso alto 80 Hz)</strong>
                    <small>Elimina retumbes, golpes en la mesa y zumbido eléctrico sin adelgazar la voz</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.voiceHighPass}
                    disabled={draftAudio.stereoMusicMode}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, voiceHighPass: e.target.checked }))
                    }
                  />
                </label>

                <label className="settings-toggle-row">
                  <div>
                    <strong>Puerta de ruido automática</strong>
                    <small>Silencia el fondo entre frases y se abre en cuanto hablas</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.voiceGate}
                    disabled={draftAudio.stereoMusicMode}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, voiceGate: e.target.checked }))
                    }
                  />
                </label>

                <label className="settings-toggle-row">
                  <div>
                    <strong>Voz más clara</strong>
                    <small>Ecualizador de presencia con de-esser: más inteligible, sin «eses» ásperas</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.voiceClarity}
                    disabled={draftAudio.stereoMusicMode}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, voiceClarity: e.target.checked }))
                    }
                  />
                </label>
              </fieldset>
            )}

            {!nativeAudio && (
              <>
                <label className="settings-toggle-row">
                  <div>
                    <strong>Supresión de ruido del navegador</strong>
                    <small>Filtro WebRTC estándar para ruido constante. Si activas la supresión IA, este se apaga solo</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.noiseSuppression}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, noiseSuppression: e.target.checked }))
                    }
                  />
                </label>

                <label className="settings-toggle-row">
                  <div>
                    <strong>Cancelación de eco</strong>
                    <small>Evita que se escuche el audio de tus bocinas en el micro</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.echoCancellation}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, echoCancellation: e.target.checked }))
                    }
                  />
                </label>

                <label className="settings-toggle-row">
                  <div>
                    <strong>Control automático de ganancia (AGC)</strong>
                    <small>Nivela automáticamente el volumen de tu micrófono</small>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="ui-switch"
                    checked={draftAudio.autoGainControl}
                    onChange={(e) =>
                      setDraftAudio((prev) => ({ ...prev, autoGainControl: e.target.checked }))
                    }
                  />
                </label>
              </>
            )}

            <label className="settings-toggle-row">
              <div>
                <strong>Modo música estéreo (Opus HQ)</strong>
                <small>Máxima fidelidad estéreo. Apaga la supresión de ruido, la cancelación de eco y el control de volumen del micro</small>
              </div>
              <input
                type="checkbox"
                role="switch"
                className="ui-switch"
                checked={draftAudio.stereoMusicMode}
                onChange={(e) =>
                  setDraftAudio((prev) => ({ ...prev, stereoMusicMode: e.target.checked }))
                }
              />
            </label>

            <VoiceHotkeysSettings />

            <div className="modal-actions">
              <button type="button" className="btn-ghost" onClick={onClose}>
                Cancelar
              </button>
              <button type="submit" className="btn-primary">
                Aplicar audio
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
