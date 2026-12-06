import { Avatar } from './Avatar.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Globe, Maximize2, RefreshCw, ExternalLink } from 'lucide-react';
import { api } from '../api/client.js';
import type { NekoConfig } from '../types/discord.js';

/** Neko v3 accepts `usr`/`pwd` query params to log in without the form. */
export function nekoUrl(config: NekoConfig | null): string {
  const base = config?.url || '/neko/';
  if (!config?.login) return base;
  const params = new URLSearchParams({ usr: config.login.usr, pwd: config.login.pwd });
  return `${base}?${params.toString()}`;
}

export function NekoPanel() {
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

  return (
    <section className="panel-stage" aria-label="Navegador Compartido Neko">
      <header className="stage-header">
        <div className="stage-title">
          <Globe size={20} className="accent-icon" />
          <h2>Navegador Compartido (Neko)</h2>
          {config?.displayName && (
            <span className="pill-quality">
              <Avatar src={config.avatarUrl} name={config.displayName} className="small" /> Usuario: {config.displayName}
            </span>
          )}
        </div>

        <div className="stage-actions">
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => {
              setReloadTick((t) => t + 1);
              void loadConfig();
            }}
          >
            <RefreshCw size={14} />
            Recargar
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={handleFullscreen}>
            <Maximize2 size={14} />
            Pantalla completa
          </button>
          <a
            href={targetUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-ghost btn-sm"
          >
            <ExternalLink size={14} />
            Nueva pestaña
          </a>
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
          <div className="stage-empty">Cargando navegador compartido...</div>
        ) : (
          <iframe
            key={reloadTick}
            title="Navegador Compartido Neko"
            src={targetUrl}
            className="neko-iframe"
            allow="autoplay; fullscreen; clipboard-read; clipboard-write"
          />
        )}
      </div>
    </section>
  );
}
