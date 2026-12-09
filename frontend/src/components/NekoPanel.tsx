import { Avatar } from './Avatar.js';
import { EmptyState } from './ui/EmptyState.js';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Globe, Maximize2, RefreshCw, ExternalLink } from 'lucide-react';
import { api } from '../api/client.js';
import type { NekoConfig, User } from '../types/discord.js';
import { StickerPicker } from './StickerPicker.js';
import { StreamReactionButton } from './StreamReactions.js';
import { useCooldownSeconds } from './StickerReactionLayer.js';

/**
 * Neko v3 accepts `usr`/`pwd` query params to log in without the form. The backend hands out a
 * one-time password that expires within a minute, so this URL is only good right after fetching
 * the config: never store it, copy it into a link or reuse it later.
 */
export function nekoUrl(config: NekoConfig | null): string {
  const base = config?.url || '/neko/';
  if (!config?.login) return base;
  const params = new URLSearchParams({ usr: config.login.usr, pwd: config.login.pwd });
  return `${base}?${params.toString()}`;
}

/**
 * Removes `usr`/`pwd` from the address of the (same-origin) Neko frame once it has loaded and
 * read them, so the password does not stay in its history or in the Referer of later requests.
 */
export function scrubNekoFrameUrl(frame: HTMLIFrameElement | null): void {
  try {
    const win = frame?.contentWindow;
    if (!win) return;
    const url = new URL(win.location.href);
    if (!url.searchParams.has('usr') && !url.searchParams.has('pwd')) return;
    url.searchParams.delete('usr');
    url.searchParams.delete('pwd');
    win.history.replaceState(win.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // Neko served from another origin: its address cannot be touched from here.
  }
}

export interface PanelReactions {
  user: User | null;
  cooldownUntil: number;
  onReact: (stickerId: string) => void;
}

/** Botón «Reaccionar» con su selector de stickers; `opens` indica hacia dónde se abre. */
export function PanelReactButton({
  reactions,
  opens = 'down',
  className = '',
  onOpenChange,
}: {
  reactions: PanelReactions;
  opens?: 'up' | 'down';
  className?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenState] = useState(false);
  const cooldownSec = useCooldownSeconds(reactions.cooldownUntil);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  return (
    <span className={`panel-react-anchor opens-${opens} ${className}`}>
      <StreamReactionButton pickerOpen={open} cooldownSec={cooldownSec} onToggle={() => setOpen(!open)} />
      {open && (
        <StickerPicker
          user={reactions.user}
          disabled={cooldownSec > 0}
          notice={cooldownSec > 0 ? `Espera ${cooldownSec} s para volver a reaccionar` : 'Un sticker cada 5 s'}
          onClose={() => setOpen(false)}
          onPick={(sticker) => {
            reactions.onReact(sticker.id);
            setOpen(false);
          }}
        />
      )}
    </span>
  );
}

export function NekoPanel({
  reactions,
  reactionLayer,
}: {
  /** Reacciones sobre el navegador (compartido por todos, sin necesidad de estar en llamada). */
  reactions?: PanelReactions;
  reactionLayer?: ReactNode;
} = {}) {
  const [config, setConfig] = useState<NekoConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const frameWrapRef = useRef<HTMLDivElement | null>(null);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cfg = await api.getNekoConfig();
      setConfig(cfg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar la configuración de Neko');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const handleFullscreen = () => {
    const el = frameWrapRef.current;
    if (el?.requestFullscreen) {
      void el.requestFullscreen().catch(() => undefined);
    }
  };

  const targetUrl = nekoUrl(config);
  const baseUrl = config?.url || '/neko/';

  /** A new tab needs its own one-time password: the iframe's one is already used or expired. */
  const openInNewTab = async () => {
    let url = baseUrl;
    try {
      url = nekoUrl(await api.getNekoConfig());
    } catch {
      // Neko will show its own login form.
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <section className="panel-stage" aria-label="Navegador Compartido Neko">
      <header className="stage-header">
        <div className="stage-title">
          <Globe size={20} className="accent-icon" />
          <h2>Navegador compartido</h2>
          {config?.displayName && (
            <span className="pill-quality">
              <Avatar src={config.avatarUrl} name={config.displayName} className="small" /> {config.displayName}
            </span>
          )}
        </div>

        <div className="stage-actions">
          {reactions && <PanelReactButton reactions={reactions} opens="down" />}
          <div className="btn-group" role="group" aria-label="Opciones del navegador">
            <button
              type="button"
              className="btn-ghost btn-sm"
              aria-label="Recargar"
              title="Recargar el navegador compartido"
              onClick={() => {
                setReloadTick((t) => t + 1);
                void loadConfig();
              }}
            >
              <RefreshCw size={14} />
              <span>Recargar</span>
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              aria-label="Pantalla completa"
              title="Pantalla completa"
              onClick={handleFullscreen}
            >
              <Maximize2 size={14} />
              <span>Pantalla completa</span>
            </button>
            <a
              href={baseUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                event.preventDefault();
                void openInNewTab();
              }}
              className="btn-ghost btn-sm"
              aria-label="Abrir en una pestaña nueva"
              title="Abrir en una pestaña nueva"
            >
              <ExternalLink size={14} />
              <span>Nueva pestaña</span>
            </a>
          </div>
        </div>
      </header>

      <div className="neko-hint">
        Instancia global única de Chromium con aceleración VA-API. Solicita el control dentro de
        Neko para navegar por turnos.
      </div>

      {error && (
        <div className="alert-banner" role="alert">
          {error}
        </div>
      )}

      <div ref={frameWrapRef} className="neko-frame-wrap">
        {loading && !config ? (
          <div className="stage-empty">
            <EmptyState
              art="browser"
              busy
              title="Abriendo el navegador"
              description="Cargando el navegador compartido…"
            />
          </div>
        ) : (
          <iframe
            key={reloadTick}
            title="Navegador Compartido Neko"
            src={targetUrl}
            onLoad={(event) => scrubNekoFrameUrl(event.currentTarget)}
            className="neko-iframe"
            allow="autoplay; fullscreen; clipboard-read; clipboard-write"
          />
        )}
        {reactionLayer}
        {reactions && (
          // Only visible in fullscreen (the header with the other button is hidden there).
          <PanelReactButton reactions={reactions} opens="down" className="neko-fs-react" />
        )}
      </div>
    </section>
  );
}
