import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type HlsType from 'hls.js';
import {
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  ListPlus,
  SkipForward,
  Trash2,
  Clapperboard,
  Film,
  Folder,
  Maximize2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { api, ApiError } from '../api/client.js';
import {
  jellyfinImageUrl,
  jellyfinTitle,
  type JellyfinItem,
  type JellyfinPlayback,
  type JellyfinState,
  type JellyfinStatus,
  type JellyfinWsMessage,
} from '../types/jellyfin.js';
import type { User } from '../types/discord.js';
import { useAutoHideControls } from '../utils/useAutoHideControls.js';
import { computeExpectedPosition, formatTimeSec } from '../utils/playlistSync.js';
import { planCinemaSync } from '../utils/cinemaSync.js';
import { sliderToGain } from '../utils/volumeCurve.js';
import { EmptyState } from './ui/EmptyState.js';
import { PanelReactButton, type PanelReactions } from './PanelReactButton.js';
import { VolumeSlider } from './ui/VolumeSlider.js';
import { useScreenWakeLock } from '../utils/screenWakeLock.js';

const PAGE = 100;
const VOLUME_KEY = 'd2.jellyfin.volume';
/** Folders whose episodes/videos can be queued all at once. */
const QUEUEABLE_FOLDERS = new Set(['Series', 'Season', 'BoxSet']);
const ERROR_TEXT_QUEUE: Record<string, string> = { QUEUE_FULL: 'La cola está llena.' };

interface JellyfinPanelProps {
  state: JellyfinState;
  clockOffsetMs: number;
  error: string | null;
  onClearError: () => void;
  onControl: (action: 'play' | 'pause' | 'seek' | 'stop' | 'next', positionSec?: number) => void;
  /** Queue edits and end-of-title reports over the room WebSocket. */
  onSend: (message: JellyfinWsMessage) => void;
  currentUser: Pick<User, 'username' | 'role'>;
  /** Sticker reactions over the video, shared by everyone (no call needed). */
  reactions?: PanelReactions;
  reactionLayer?: ReactNode;
}

interface Crumb {
  id: string | null;
  name: string;
}

const ERROR_TEXT: Record<string, string> = {
  JELLYFIN_DISABLED: 'Jellyfin no está configurado en el servidor.',
  JELLYFIN_UNREACHABLE: 'Jellyfin no responde: ¿está encendido?',
  JELLYFIN_AUTH: 'Jellyfin rechazó la clave API del servidor.',
  JELLYFIN_NOT_FOUND: 'Eso ya no existe en Jellyfin.',
  NOT_PLAYABLE: 'Eso no se puede reproducir.',
};

function errorText(err: unknown): string {
  if (err instanceof ApiError) return ERROR_TEXT[err.message] ?? err.message;
  return err instanceof Error ? err.message : 'Error con Jellyfin';
}

function itemSubtitle(item: JellyfinItem): string {
  const parts: string[] = [];
  if (item.isFolder) {
    if (item.childCount !== null) parts.push(`${item.childCount} elementos`);
    else parts.push(item.type === 'Series' ? 'Serie' : item.type === 'Season' ? 'Temporada' : 'Carpeta');
  } else {
    if (item.seriesName) parts.push(item.seriesName);
    if (item.productionYear) parts.push(String(item.productionYear));
    if (item.runtimeSec) parts.push(formatTimeSec(item.runtimeSec));
  }
  return parts.join(' · ');
}

function loadVolume(): number {
  const raw = Number(globalThis.localStorage?.getItem(VOLUME_KEY));
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 && globalThis.localStorage?.getItem(VOLUME_KEY) !== null ? raw : 0.8;
}

/**
 * «Cine compartido»: browse the Jellyfin library and watch together. The shared clock (play,
 * pause, position) lives on the server like the playlist's; each viewer gets its own stream from
 * the backend proxy (direct file or HLS transcode) and keeps its own audio/subtitle choice.
 */
export function JellyfinPanel({
  state,
  clockOffsetMs,
  error,
  onClearError,
  onControl,
  onSend,
  currentUser,
  reactions,
  reactionLayer,
}: JellyfinPanelProps) {
  const [status, setStatus] = useState<JellyfinStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      setStatus(await api.jellyfinStatus());
    } catch (err) {
      setStatus({ configured: true, reachable: false, message: errorText(err) });
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const ready = status?.configured && status.reachable;

  return (
    <section className="panel-stage jellyfin-panel" aria-label="Cine compartido">
      <header className="stage-header">
        <div className="stage-title">
          <Clapperboard size={20} className="accent-icon" />
          <h2>Cine compartido</h2>
          {status?.serverName && <span className="pill-quality">{status.serverName}</span>}
        </div>
        <div className="stage-actions">
          {state.item && (
            <button
              type="button"
              className="btn-danger btn-sm"
              aria-label="Parar para todos"
              title="Quitar el título para todo el grupo"
              onClick={() => onControl('stop')}
            >
              <Square size={14} />
              <span>Parar</span>
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="alert-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="icon-btn-sm" aria-label="Cerrar aviso" onClick={onClearError}>
            <X size={14} />
          </button>
        </div>
      )}

      {statusLoading && !status ? (
        <div className="stage-empty">
          <EmptyState art="tape" busy title="Rebobinando" description="Conectando con Jellyfin…" />
        </div>
      ) : !status?.configured ? (
        <div className="stage-empty">
          <EmptyState
            art="signal"
            title="Sin proyector"
            description="Este servidor aún no tiene Jellyfin conectado. El admin debe definir JELLYFIN_URL y JELLYFIN_API_KEY."
          />
        </div>
      ) : !ready ? (
        <div className="stage-empty">
          <EmptyState
            art="signal"
            title="Sin señal"
            description={status.message ? (ERROR_TEXT[status.error ?? ''] ?? status.message) : 'Jellyfin no responde.'}
            actions={
              <button type="button" className="btn-primary" onClick={() => void loadStatus()}>
                <RefreshCw size={15} />
                Reintentar
              </button>
            }
          />
        </div>
      ) : (
        <div className="playlist-body jellyfin-body">
          <JellyfinPlayer
            state={state}
            clockOffsetMs={clockOffsetMs}
            onControl={onControl}
            onSend={onSend}
            reactions={reactions}
            reactionLayer={reactionLayer}
          />
          <aside className="queue-column jellyfin-side" aria-label="Biblioteca y cola">
            <JellyfinLibrary />
            <JellyfinQueue state={state} onSend={onSend} currentUser={currentUser} />
          </aside>
        </div>
      )}
    </section>
  );
}

function JellyfinPlayer({
  state,
  clockOffsetMs,
  onControl,
  onSend,
  reactions,
  reactionLayer,
}: Pick<JellyfinPanelProps, 'state' | 'clockOffsetMs' | 'onControl' | 'onSend' | 'reactions' | 'reactionLayer'>) {
  const item = state.item;
  const itemId = item?.id ?? null;
  const columnRef = useRef<HTMLDivElement | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Fullscreen behaves like a normal player: controls and cursor hide while the mouse rests.
  const autoHide = useAutoHideControls({ disabled: !isFullscreen, initialMs: 3000, idleMs: 2500 });

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null && document.fullscreenElement === columnRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playback, setPlayback] = useState<JellyfinPlayback | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [audioIndex, setAudioIndex] = useState<number | undefined>(undefined);
  const [subtitleIndex, setSubtitleIndex] = useState(-1);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [volume, setVolume] = useState(loadVolume);
  const [muted, setMuted] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [scrubSec, setScrubSec] = useState<number | null>(null);
  /** Bumped by «Resincronizar»/«Reintentar»: asks for a fresh stream. */
  const [reloadKey, setReloadKey] = useState(0);
  const scrubTimer = useRef<number | null>(null);
  // A film playing for everyone: keep the screen on (Chromium alone does not when it is muted here).
  useScreenWakeLock(Boolean(itemId) && state.isPlaying);

  const expectedNow = useCallback(
    () => computeExpectedPosition(state.positionSec, state.isPlaying, state.updatedAtMs, Date.now() + clockOffsetMs),
    [state.positionSec, state.isPlaying, state.updatedAtMs, clockOffsetMs],
  );
  const [displaySec, setDisplaySec] = useState(expectedNow);

  // New title: back to the default tracks.
  useEffect(() => {
    setAudioIndex(undefined);
    setSubtitleIndex(-1);
    setAutoplayBlocked(false);
  }, [itemId]);

  // Ask the backend for this viewer's stream (again when the audio track changes).
  useEffect(() => {
    setPlayback(null);
    setLoadError(null);
    if (!itemId) return;
    let cancelled = false;
    let session: string | null = null;
    api
      .jellyfinPlayback(itemId, audioIndex)
      .then((p) => {
        if (cancelled) {
          api.jellyfinStop(p.playSessionId);
          return;
        }
        session = p.playSessionId;
        setPlayback(p);
        if (subtitleIndex === -1) {
          const def = p.subtitles.find((s) => s.isDefault && s.url);
          if (def) setSubtitleIndex(def.index);
        }
      })
      .catch((err) => !cancelled && setLoadError(errorText(err)));
    const onUnload = () => session && api.jellyfinStop(session);
    window.addEventListener('pagehide', onUnload);
    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', onUnload);
      if (session) api.jellyfinStop(session);
    };
    // subtitleIndex is only read to keep a user's choice; it must not reload the stream.
  }, [itemId, audioIndex, reloadKey]);

  // Attach the stream: native for direct files, hls.js (loaded on demand) for transcodes.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playback) return;
    let hls: HlsType | null = null;
    let disposed = false;
    if (playback.kind === 'direct') {
      video.src = playback.url;
    } else {
      void import('hls.js').then(({ default: Hls }) => {
        if (disposed) return;
        if (Hls.isSupported()) {
          // A deeper forward buffer rides out the bursts of a ~12 Mbps VPN uplink shared by
          // every viewer; the back buffer stays small to save memory.
          hls = new Hls({ maxBufferLength: 60, maxMaxBufferLength: 120, backBufferLength: 20, maxBufferHole: 1 });
          hls.on(Hls.Events.ERROR, (_e, data) => {
            if (data.fatal) setLoadError('Se cortó la transcodificación de Jellyfin. Pulsa «Resincronizar».');
          });
          hls.loadSource(playback.url);
          hls.attachMedia(video);
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = playback.url;
        } else {
          setLoadError('Este dispositivo no puede reproducir HLS.');
        }
      });
    }
    return () => {
      disposed = true;
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [playback]);

  const gain = muted ? 0 : Math.min(1, sliderToGain(volume));
  useEffect(() => {
    if (videoRef.current) videoRef.current.volume = gain;
    globalThis.localStorage?.setItem(VOLUME_KEY, String(volume));
  }, [gain, volume, playback]);

  // Subtitles: only the chosen text track is shown.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playback) return;
    const apply = () => {
      const tracks = video.textTracks;
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i]!;
        t.mode = t.id === `sub-${subtitleIndex}` ? 'showing' : 'disabled';
      }
    };
    apply();
    video.textTracks.addEventListener?.('addtrack', apply);
    return () => video.textTracks.removeEventListener?.('addtrack', apply);
  }, [subtitleIndex, playback]);

  const lastSeekAt = useRef(0);
  const bufferingRef = useRef(false);
  bufferingRef.current = buffering;

  const sync = useCallback(
    (force = false) => {
      const video = videoRef.current;
      if (!video || !playback || video.readyState < 1) return;
      const now = Date.now();
      const plan = planCinemaSync({
        actualSec: video.currentTime || 0,
        expectedSec: expectedNow(),
        buffering: bufferingRef.current || video.readyState < 3 || video.seeking,
        sinceLastSeekMs: now - lastSeekAt.current,
        force,
      });
      if (plan.seekTo !== null) {
        lastSeekAt.current = now;
        try {
          video.currentTime = plan.seekTo;
        } catch {
          /* not seekable yet */
        }
      }
      const rate = state.isPlaying ? plan.rate : 1;
      if (video.playbackRate !== rate) video.playbackRate = rate;
      if (state.isPlaying && video.paused && !video.ended) {
        video.play()?.catch(() => setAutoplayBlocked(true));
      } else if (!state.isPlaying && !video.paused) {
        video.pause();
      }
    },
    [expectedNow, playback, state.isPlaying],
  );

  useEffect(() => {
    sync(true);
  }, [state.updatedAtMs, sync]);

  useEffect(() => {
    const tick = () => {
      setDisplaySec(expectedNow());
      sync(false);
    };
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, [expectedNow, sync]);

  useEffect(
    () => () => {
      if (scrubTimer.current) window.clearTimeout(scrubTimer.current);
    },
    [],
  );

  const duration = playback?.runtimeSec ?? item?.runtimeSec ?? 0;
  const shownSec = scrubSec ?? displaySec;

  const seekTo = (sec: number) => {
    setScrubSec(sec);
    if (scrubTimer.current) window.clearTimeout(scrubTimer.current);
    scrubTimer.current = window.setTimeout(() => {
      onControl('seek', sec);
      setScrubSec(null);
    }, 250);
  };

  const toggleFullscreen = () => {
    const el = columnRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.();
  };

  const textSubs = playback?.subtitles.filter((s) => s.url) ?? [];

  return (
    <div
      ref={columnRef}
      className={`player-column jellyfin-player${isFullscreen ? ' is-fs' : ''}${isFullscreen && !autoHide.visible ? ' controls-hidden' : ''}`}
      {...(isFullscreen ? autoHide.handlers : {})}
    >
      <div className="player-frame">
        {item && reactionLayer}
        {!item ? (
          <EmptyState
            art="blank-tape"
            title="Cinta en blanco"
            description="Elige una película o un episodio en la biblioteca: lo veréis todos a la vez."
          />
        ) : loadError ? (
          <EmptyState
            art="signal"
            title="Sin señal"
            description={loadError}
            actions={
              <button
                type="button"
                className="btn-primary"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                <RefreshCw size={15} />
                Reintentar
              </button>
            }
          />
        ) : (
          <>
            <video
              ref={videoRef}
              className="direct-video"
              playsInline
              preload="auto"
              onLoadedMetadata={() => sync(true)}
              onWaiting={() => setBuffering(true)}
              onPlaying={() => setBuffering(false)}
              onCanPlay={() => setBuffering(false)}
              onEnded={() => itemId && onSend({ type: 'jellyfin:ended', itemId })}
              onDoubleClick={toggleFullscreen}
            >
              {textSubs.map((s) => (
                <track key={s.index} id={`sub-${s.index}`} kind="subtitles" src={s.url!} label={s.label} srcLang={s.language ?? undefined} />
              ))}
            </video>
            {(!playback || buffering) && (
              <div className="jellyfin-overlay" role="status">
                <EmptyState art="tape" busy compact title="Rebobinando" description={playback?.kind === 'hls' ? 'Jellyfin está preparando el vídeo…' : 'Cargando…'} />
              </div>
            )}
            {autoplayBlocked && (
              <div className="jellyfin-overlay">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    setAutoplayBlocked(false);
                    videoRef.current?.play()?.catch(() => setAutoplayBlocked(true));
                  }}
                >
                  <Play size={16} />
                  Ver con el grupo
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <div
        className="transport-bar"
        onPointerEnter={() => autoHide.hold(true)}
        onPointerLeave={() => autoHide.hold(false)}
      >
        <div className="transport-buttons">
          <button
            type="button"
            className="btn-primary"
            aria-label={state.isPlaying ? 'Pausar para todos' : 'Reproducir para todos'}
            disabled={!item}
            onClick={() => onControl(state.isPlaying ? 'pause' : 'play', Math.floor(shownSec))}
          >
            {state.isPlaying ? <Pause size={16} /> : <Play size={16} />}
            {state.isPlaying ? 'Pausar' : 'Reproducir'}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Siguiente de la cola"
            title={state.queue[0] ? `Siguiente: ${jellyfinTitle(state.queue[0])}` : 'La cola está vacía'}
            disabled={state.queue.length === 0}
            onClick={() => onControl('next')}
          >
            <SkipForward size={16} />
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={!item}
            title="Volver a cargar el vídeo y alinearlo con el grupo"
            onClick={() => setReloadKey((k) => k + 1)}
          >
            <RefreshCw size={14} />
            Resincronizar
          </button>
        </div>

        <div className="transport-seek">
          <span className="time-code">{formatTimeSec(shownSec)}</span>
          <input
            type="range"
            aria-label="Posición de reproducción"
            min={0}
            max={Math.max(1, Math.ceil(duration))}
            value={Math.floor(Math.min(shownSec, duration || shownSec))}
            disabled={!item || !duration}
            onChange={(e) => seekTo(Number(e.target.value))}
          />
          {duration > 0 && <span className="time-code">{formatTimeSec(duration)}</span>}
        </div>

        {playback && (playback.audioTracks.length > 1 || textSubs.length > 0) && (
          <div className="jellyfin-tracks">
            {playback.audioTracks.length > 1 && (
              <select
                aria-label="Pista de audio"
                value={audioIndex ?? playback.audioTracks.find((t) => t.isDefault)?.index ?? playback.audioTracks[0]!.index}
                onChange={(e) => setAudioIndex(Number(e.target.value))}
              >
                {playback.audioTracks.map((t) => (
                  <option key={t.index} value={t.index}>
                    {t.label}
                  </option>
                ))}
              </select>
            )}
            {textSubs.length > 0 && (
              <select aria-label="Subtítulos" value={subtitleIndex} onChange={(e) => setSubtitleIndex(Number(e.target.value))}>
                <option value={-1}>Sin subtítulos</option>
                {textSubs.map((s) => (
                  <option key={s.index} value={s.index}>
                    {s.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        <div className="transport-volume">
          <button
            type="button"
            className={`icon-btn-sm ${muted || volume === 0 ? 'is-off' : ''}`}
            aria-label={muted ? 'Activar sonido' : 'Silenciar reproductor'}
            title={muted ? 'Activar sonido' : 'Silenciar reproductor'}
            onClick={() => setMuted((m) => !m)}
          >
            {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
          </button>
          <VolumeSlider
            label="Volumen del cine"
            value={muted ? 0 : volume}
            onChange={(next) => {
              setVolume(next);
              if (next > 0 && muted) setMuted(false);
            }}
          />
          <button type="button" className="icon-btn-sm" aria-label="Pantalla completa" title="Pantalla completa" onClick={toggleFullscreen} disabled={!item}>
            <Maximize2 size={15} />
          </button>
        </div>
        {reactions && (
          // In the transport bar so it also works in fullscreen; the bar stays up while the picker is open.
          <PanelReactButton reactions={reactions} opens="up" onOpenChange={(open) => autoHide.hold(open)} />
        )}
      </div>

      {item && (
        <div className="jellyfin-now">
          <span className="section-label">En pantalla</span>
          <span className="jellyfin-now-title">{jellyfinTitle(item)}</span>
          {state.startedBy && <span className="search-sub">puesto por {state.startedBy}</span>}
          {playback && (
            <span className="pill-quality" title={playback.kind === 'hls' ? 'Jellyfin convierte el vídeo para este dispositivo' : 'El archivo tal cual, sin convertir'}>
              {playback.kind === 'hls' ? 'Transcodificado' : 'Original'}
              {playback.bitrateBps ? ` · ${(playback.bitrateBps / 1_000_000).toFixed(1)} Mbps` : ''}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function JellyfinLibrary() {
  const [trail, setTrail] = useState<Crumb[]>([{ id: null, name: 'Bibliotecas' }]);
  const [items, setItems] = useState<JellyfinItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<string | null>(null);
  const [watching, setWatching] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const current = trail[trail.length - 1]!;

  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 3500);
    return () => window.clearTimeout(t);
  }, [notice]);

  const load = useCallback(
    async (start = 0) => {
      setLoading(true);
      setError(null);
      try {
        if (search) {
          const res = await api.jellyfinItems({ search, start, limit: PAGE });
          setItems((prev) => (start === 0 ? res.items : [...prev, ...res.items]));
          setTotal(res.total);
        } else if (current.id === null) {
          const res = await api.jellyfinViews();
          setItems(res.items);
          setTotal(res.items.length);
        } else {
          const res = await api.jellyfinItems({ parentId: current.id, start, limit: PAGE });
          setItems((prev) => (start === 0 ? res.items : [...prev, ...res.items]));
          setTotal(res.total);
        }
      } catch (err) {
        setError(errorText(err));
      } finally {
        setLoading(false);
      }
    },
    [current.id, search],
  );

  useEffect(() => {
    setItems([]);
    void load(0);
  }, [load]);

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    setSearch(q || null);
  };

  const watch = async (item: JellyfinItem) => {
    setWatching(item.id);
    setError(null);
    try {
      await api.jellyfinWatch(item.id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWatching(null);
    }
  };

  const enqueue = async (item: JellyfinItem) => {
    setWatching(item.id);
    setError(null);
    try {
      const res = await api.jellyfinQueue(item.id);
      setNotice(
        res.added === 1
          ? `«${item.name}» va a la cola`
          : `${res.added} títulos a la cola${res.added < res.requested ? ` (no cabían ${res.requested - res.added})` : ''}`,
      );
    } catch (err) {
      setError(ERROR_TEXT_QUEUE[(err as Error).message] ?? errorText(err));
    } finally {
      setWatching(null);
    }
  };

  return (
    <section className="jellyfin-library" aria-label="Biblioteca de Jellyfin">
      <form className="jellyfin-search" role="search" onSubmit={submitSearch}>
        <input
          type="search"
          placeholder="Buscar películas y series"
          aria-label="Buscar en Jellyfin"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!e.target.value.trim()) setSearch(null);
          }}
        />
        <button type="submit" className="icon-btn-sm" aria-label="Buscar">
          <Search size={15} />
        </button>
      </form>

      <div className="section-header">
        {search ? (
          <>
            <button type="button" className="btn-ghost btn-xs" onClick={() => { setSearch(null); setQuery(''); }}>
              <ChevronLeft size={13} /> Volver
            </button>
            <span className="section-label jellyfin-crumb">«{search}»</span>
          </>
        ) : (
          <>
            {trail.length > 1 && (
              <button type="button" className="btn-ghost btn-xs" aria-label="Subir un nivel" onClick={() => setTrail((t) => t.slice(0, -1))}>
                <ChevronLeft size={13} /> Atrás
              </button>
            )}
            <span className="section-label jellyfin-crumb" title={trail.map((c) => c.name).join(' / ')}>
              {current.name}
            </span>
          </>
        )}
      </div>

      {error ? (
        <EmptyState
          art="signal"
          compact
          title="Sin señal"
          description={error}
          actions={
            <button type="button" className="btn-ghost btn-sm" onClick={() => void load(0)}>
              <RefreshCw size={14} /> Reintentar
            </button>
          }
        />
      ) : loading && items.length === 0 ? (
        <EmptyState art="tape" busy compact title="Rebobinando" description="Leyendo la biblioteca…" />
      ) : items.length === 0 ? (
        <EmptyState art="blank-tape" compact title="Estantería vacía" description={search ? 'Nada coincide con la búsqueda.' : 'No hay nada aquí.'} />
      ) : (
        <ul className="jellyfin-list">
          {items.map((item) => (
            <li key={item.id} className="search-result-row jellyfin-row">
              {item.hasImage ? (
                <img className="search-thumb jellyfin-thumb" src={jellyfinImageUrl(item.id, 160)} alt="" loading="lazy" />
              ) : (
                <span className="search-thumb jellyfin-thumb jellyfin-thumb-empty" aria-hidden="true">
                  {item.isFolder ? <Folder size={18} /> : <Film size={18} />}
                </span>
              )}
              {item.isFolder ? (
                <button
                  type="button"
                  className="search-meta jellyfin-open"
                  onClick={() => {
                    setSearch(null);
                    setTrail((t) => [...(search ? [t[0]!] : t), { id: item.id, name: item.name }]);
                  }}
                >
                  <span className="search-title">{item.name}</span>
                  <span className="search-sub">{itemSubtitle(item)}</span>
                </button>
              ) : (
                <div className="search-meta" title={item.overview ?? undefined}>
                  <div className="search-title">{item.indexNumber !== null && item.seriesName ? `${item.indexNumber}. ${item.name}` : item.name}</div>
                  <div className="search-sub">{itemSubtitle(item)}</div>
                </div>
              )}
              {(item.playable || QUEUEABLE_FOLDERS.has(item.type)) && (
                <span className="jellyfin-row-actions">
                  <button
                    type="button"
                    className="icon-btn-sm"
                    aria-label={item.playable ? `Añadir ${item.name} a la cola` : `Añadir todo ${item.name} a la cola`}
                    title={item.playable ? 'Añadir a la cola' : 'Añadir todos los episodios a la cola'}
                    disabled={watching !== null}
                    onClick={() => void enqueue(item)}
                  >
                    <ListPlus size={15} />
                  </button>
                  {item.playable && (
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      aria-label={`Ver ${item.name} con el grupo`}
                      title="Empezar ya para todos"
                      disabled={watching !== null}
                      onClick={() => void watch(item)}
                    >
                      <Play size={13} /> Ver
                    </button>
                  )}
                </span>
              )}
            </li>
          ))}
          {items.length < total && (
            <li>
              <button type="button" className="btn-ghost btn-sm jellyfin-more" disabled={loading} onClick={() => void load(items.length)}>
                {loading ? 'Cargando…' : `Cargar más (${total - items.length})`}
              </button>
            </li>
          )}
        </ul>
      )}
      <span className="jellyfin-notice" role="status" aria-live="polite">
        {notice}
      </span>
    </section>
  );
}

/** Shared «A continuación» queue: when a title ends, the first entry starts for everyone. */
function JellyfinQueue({ state, onSend, currentUser }: Pick<JellyfinPanelProps, 'state' | 'onSend' | 'currentUser'>) {
  const isAdmin = currentUser.role === 'admin';
  const { queue } = state;
  return (
    <section className="jellyfin-queue" aria-label="Cola del cine">
      <div className="section-header">
        <span className="section-label">A continuación ({queue.length})</span>
        {isAdmin && queue.length > 0 && (
          <button type="button" className="btn-ghost btn-xs" onClick={() => onSend({ type: 'jellyfin:queueClear' })}>
            Vaciar
          </button>
        )}
      </div>
      {queue.length === 0 ? (
        <EmptyState
          art="blank-tape"
          compact
          title="Cola vacía"
          description="Añade títulos con + desde la biblioteca: al terminar uno empieza el siguiente."
        />
      ) : (
        <ol className="queue-list jellyfin-queue-list">
          {queue.map((q, i) => (
            <li key={q.queueId} className="queue-item jellyfin-queue-item">
              <span className="jellyfin-queue-n" aria-hidden="true">
                {i + 1}
              </span>
              <div className="search-meta">
                <div className="search-title" title={jellyfinTitle(q)}>
                  {jellyfinTitle(q)}
                </div>
                <div className="search-sub">
                  {q.runtimeSec ? `${formatTimeSec(q.runtimeSec)} · ` : ''}de {q.addedBy}
                </div>
              </div>
              <span className="jellyfin-row-actions">
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label={`Ver ${q.name} ahora`}
                  title="Ver ahora"
                  onClick={() => onSend({ type: 'jellyfin:queuePlay', queueId: q.queueId })}
                >
                  <Play size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label={`Subir ${q.name}`}
                  disabled={i === 0}
                  onClick={() => onSend({ type: 'jellyfin:queueMove', queueId: q.queueId, toIndex: i - 1 })}
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label={`Bajar ${q.name}`}
                  disabled={i === queue.length - 1}
                  onClick={() => onSend({ type: 'jellyfin:queueMove', queueId: q.queueId, toIndex: i + 1 })}
                >
                  <ChevronDown size={14} />
                </button>
                {(isAdmin || q.addedBy === currentUser.username) && (
                  <button
                    type="button"
                    className="icon-btn-sm danger"
                    aria-label={`Quitar ${q.name} de la cola`}
                    onClick={() => onSend({ type: 'jellyfin:queueRemove', queueId: q.queueId })}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
