import { useState, type FormEvent } from 'react';
import { Lock, ShieldCheck, UserPlus, LogIn } from 'lucide-react';
import { brandName, brandNameSize, useBrand } from '../utils/brand.js';
import { BrandMark } from './ui/BrandMark.js';

interface AuthGateProps {
  onLogin: (username: string, password: string) => Promise<void>;
  onRegister: (username: string, password: string, inviteCode: string) => Promise<void>;
  error: string | null;
  loading: boolean;
}

export function AuthGate({ onLogin, onRegister, error, loading }: AuthGateProps) {
  const initialInvite =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('invite')?.trim() ?? ''
      : '';
  const [mode, setMode] = useState<'login' | 'register'>(initialInvite ? 'register' : 'login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState(initialInvite);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setLocalError('Introduce tu usuario y contraseña.');
      return;
    }

    if (mode === 'register') {
      if (!/^[A-Za-z0-9_.-]{3,32}$/.test(trimmedUser)) {
        setLocalError('El usuario debe tener entre 3 y 32 caracteres (letras, números, _ . -).');
        return;
      }
      if (password.length < 8) {
        setLocalError('La contraseña debe tener al menos 8 caracteres.');
        return;
      }
      if (!inviteCode.trim()) {
        setLocalError('Necesitas el código de invitación del servidor.');
        return;
      }
    }

    try {
      if (mode === 'login') {
        await onLogin(trimmedUser, password);
      } else {
        await onRegister(trimmedUser, password, inviteCode.trim());
      }
    } catch {
      // Error surfaced via parent `error` prop
    }
  };

  const brand = useBrand();
  const displayedError = localError ?? error;

  return (
    <div className="auth-backdrop">
      <div className="auth-card">
        <div className="auth-brand">
          <BrandMark size={56} className="auth-logo" />
          <div className="auth-brand-text">
            <h1 className={`brand-size-${brandNameSize(brand)}`} title={brandName(brand)}>
              {brandName(brand)}
            </h1>
            {brand.tagline && <p title={brand.tagline}>{brand.tagline}</p>}
          </div>
        </div>

        <div className="auth-tabs" role="tablist" aria-label="Modo de acceso">
          <button
            type="button"
            className={`auth-tab ${mode === 'login' ? 'active' : ''}`}
            onClick={() => {
              setMode('login');
              setLocalError(null);
            }}
          >
            <LogIn size={16} />
            Iniciar sesión
          </button>
          <button
            type="button"
            className={`auth-tab ${mode === 'register' ? 'active' : ''}`}
            onClick={() => {
              setMode('register');
              setLocalError(null);
            }}
          >
            <UserPlus size={16} />
            Registrarse
          </button>
        </div>

        {displayedError && (
          <div className="alert-banner" role="alert">
            {displayedError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="auth-form">
          <label htmlFor="auth-username">
            Usuario
            <input
              id="auth-username"
              type="text"
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="tu_nick"
              disabled={loading}
              required
            />
          </label>

          <label htmlFor="auth-password">
            Contraseña
            <input
              id="auth-password"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              disabled={loading}
              required
            />
          </label>

          {mode === 'register' && (
            <label htmlFor="auth-invite">
              <span className="label-inline">
                <ShieldCheck size={14} /> Código de invitación
              </span>
              <input
                id="auth-invite"
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="Código secreto del servidor"
                disabled={loading}
                required
              />
            </label>
          )}

          <button type="submit" className="btn-primary auth-submit" disabled={loading}>
            <Lock size={16} />
            {loading
              ? 'Conectando...'
              : mode === 'login'
                ? 'Entrar al servidor'
                : 'Crear cuenta'}
          </button>
        </form>
      </div>
    </div>
  );
}
