import { useState, type FormEvent } from 'react';
import { KeyRound } from 'lucide-react';
import { api, ApiError } from '../api/client.js';

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return 'La contraseña actual no es correcta.';
    if (err.status === 429) return 'Demasiados intentos fallidos. Espera unos minutos y vuelve a probar.';
    if (err.status === 400 && /different/i.test(err.message)) return 'La nueva contraseña debe ser distinta de la actual.';
    if (err.status === 400) return `La nueva contraseña debe tener entre ${PASSWORD_MIN_LENGTH} y ${PASSWORD_MAX_LENGTH} caracteres.`;
  }
  return err instanceof Error ? err.message : 'No se pudo cambiar la contraseña';
}

/**
 * «Cambiar contraseña» block of the profile tab: current + new + confirmation. Its own form (it
 * cannot live inside the profile form) and its own zone, so the profile keeps the only primary
 * button. On success the server closes every other session of the account.
 */
export function PasswordChangeForm() {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const reset = () => {
    setCurrent('');
    setNext('');
    setConfirm('');
    setError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setDone(null);
    if (!current) {
      setError('Escribe tu contraseña actual.');
      return;
    }
    if (next.length < PASSWORD_MIN_LENGTH || next.length > PASSWORD_MAX_LENGTH) {
      setError(`La nueva contraseña debe tener entre ${PASSWORD_MIN_LENGTH} y ${PASSWORD_MAX_LENGTH} caracteres.`);
      return;
    }
    if (next !== confirm) {
      setError('La confirmación no coincide con la nueva contraseña.');
      return;
    }
    if (next === current) {
      setError('La nueva contraseña debe ser distinta de la actual.');
      return;
    }
    setBusy(true);
    try {
      const { revokedSessions } = await api.changePassword({ currentPassword: current, newPassword: next });
      reset();
      setOpen(false);
      setDone(
        revokedSessions > 0
          ? `Contraseña cambiada. Se cerró la sesión en ${revokedSessions === 1 ? 'otro dispositivo' : `otros ${revokedSessions} dispositivos`}.`
          : 'Contraseña cambiada.',
      );
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="password-change">
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => {
            setOpen(true);
            setDone(null);
          }}
        >
          <KeyRound size={14} />
          Cambiar contraseña
        </button>
        {done && (
          <p className="password-change-done" role="status">
            {done}
          </p>
        )}
      </div>
    );
  }

  return (
    <form className="password-change password-change-box" onSubmit={(e) => void handleSubmit(e)} aria-label="Cambiar contraseña">
      <div className="password-change-title">
        <KeyRound size={14} />
        <span>Cambiar contraseña</span>
      </div>
      <label className="field-label">
        Contraseña actual
        <input
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          maxLength={256}
          disabled={busy}
          autoFocus
        />
      </label>
      <label className="field-label">
        Nueva contraseña
        <input
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          maxLength={PASSWORD_MAX_LENGTH}
          disabled={busy}
          aria-describedby="password-change-hint"
        />
      </label>
      <label className="field-label">
        Confirmar nueva contraseña
        <input
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          maxLength={PASSWORD_MAX_LENGTH}
          disabled={busy}
        />
      </label>
      <small id="password-change-hint" className="password-change-hint">
        Mínimo {PASSWORD_MIN_LENGTH} caracteres. Al cambiarla se cerrará la sesión en tus otros dispositivos.
      </small>
      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}
      <div className="password-change-actions">
        <button
          type="button"
          className="btn-ghost btn-sm"
          disabled={busy}
          onClick={() => {
            reset();
            setOpen(false);
          }}
        >
          Cancelar
        </button>
        <button type="submit" className="btn-ghost btn-sm" disabled={busy}>
          {busy ? 'Cambiando…' : 'Cambiar contraseña'}
        </button>
      </div>
    </form>
  );
}
