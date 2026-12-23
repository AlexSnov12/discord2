import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { VolumeSlider } from './ui/VolumeSlider.js';
import { sliderToGain, youtubeVolumeFromGain } from '../utils/volumeCurve.js';
import { updateListeningPrefs, useListeningPrefs } from '../utils/listeningPrefs.js';
import { useDuckFactor } from '../utils/playlistDucking.js';
import {
  ListMusic,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Plus,
  RefreshCw,
  Headphones,
  Search,
  Volume2,
  VolumeX,
  X,
  LogIn,
  LogOut,
  ExternalLink,
  Maximize2,
  Minimize2,
  ListOrdered,
  SlidersHorizontal,
  Shuffle,
  Eye,
  EyeOff,
  GripHorizontal,
  MoveDiagonal2,
} from 'lucide-react';
import { exitDocumentFullscreen, getFullscreenElement, requestElementFullscreen } from '../utils/fullscreenStage.js';
import { useAutoHideControls } from '../utils/useAutoHideControls.js';
import { DEFAULT_ASPECT, useMiniPlayerGeometry } from '../utils/miniPlayerGeometry.js';
import { isNarrowScreen, useNarrowScreen } from '../utils/useNarrowScreen.js';
import {
  fullscreenPortalHost,
  useFullscreenElement,
  useTopLayerWhileFullscreen,
} from '../utils/useTopLayerWhileFullscreen.js';
import { createPortal } from 'react-dom';
import { api } from '../api/client.js';
import { PlaylistImportCard } from './PlaylistImportCard.js';
import { SavedPlaylists } from './SavedPlaylists.js';
import { EmptyState } from './ui/EmptyState.js';
import { SaveQueueButton } from './QueueSaveControls.js';
import { QueueList } from './QueueList.js';
import { StickerPicker } from './StickerPicker.js';
import { MediaSearchResults } from './MediaSearchResults.js';
import { StreamReactionButton } from './StreamReactions.js';
import { useCooldownSeconds } from './StickerReactionLayer.js';
import { SpotifyImportCard } from './SpotifyImportCard.js';
import type { MediaSearchResult, PlaylistPreview, PlaylistState, PresenceUser, SpotifyPreview, User } from '../types/discord.js';
import { PlaylistListeners } from './PlaylistListeners.js';
import {
  classifyMediaUrl,
  computeExpectedPosition,
  extractYouTubeId,
  extractYouTubePlaylistId,
  formatTimeSec,
  isSpotifyListUrl,
  shouldCorrectDrift,
} from '../utils/playlistSync.js';
import { useAppWindowVisible } from '../utils/windowVisibility.js';

interface PlaylistPanelProps {
  playlist: PlaylistState;
  error: string | null;
  clockOffsetMs?: number;
  isAdmin?: boolean;
  onAdd: (url: string, title?: string) => void;
  /** Añade varias pistas de una vez; `play` empieza por la primera añadida. */
  onAddMany?: (items: Array<{ url: string; title?: string }>, play?: boolean) => void;
  onControl: (
    action: 'play' | 'pause' | 'seek' | 'next' | 'prev' | 'select',
    opts?: { positionSec?: number; index?: number },
  ) => void;
  onRemove: (itemId: string | number) => void;
  /** Mueve una pista de la cola; `toIndex` es el índice final tras moverla. */
  onMove: (itemId: string | number, toIndex: number) => void;
  onClear?: () => void;
  /** Mezcla toda la cola (la pista actual queda primera y sigue sonando). */
  onShuffle?: () => void;
  onEnded?: (itemId: string | number) => void;
  /** El usuario participa en la reproducción compartida (solo entonces se crea el reproductor). */
  joined: boolean;
  onJoin: () => void;
  onLeave: () => void;
  /** Panel montado pero fuera de pantalla (otra vista activa): el reproductor sigue vivo. */
  background?: boolean;
  /** Pide volver a la vista Playlist (botón de la barra en segundo plano). */
  onOpen?: () => void;
  /**
   * Móvil: hueco del cajón de canales (encima de la tarjeta del usuario) donde va la barra en segundo
   * plano en vez de la franja inferior del chat. En pantallas anchas se ignora.
   */
  dockHost?: HTMLElement | null;
  /** Se pulsó «Mostrar vídeo» en la barra en segundo plano (App cierra el cajón para que se vea). */
  onShowVideo?: () => void;
  /** Quién está unido ahora a la reproducción (presencia `playlistListening`). */
  listeners?: PresenceUser[];
  /** Capa de reacciones con sticker que se dibuja dentro del frame del reproductor. */
  reactionLayer?: ReactNode;
  /** Sticker reactions on the video (only while in a voice channel). */
  reactions?: {
    user: User | null;
    cooldownUntil: number;
    onReact: (stickerId: string) => void;
  };
}

interface YTPlayerInstance {
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  setVolume?: (volume: number) => void;
  mute?: () => void;
  unMute?: () => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  loadVideoById: (videoId: string, startSeconds?: number) => void;
  cueVideoById: (videoId: string, startSeconds?: number) => void;
  destroy: () => void;
}

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          videoId?: string;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: () => void;
            onStateChange?: (e: { data: number }) => void;
            onAutoplayBlocked?: () => void;
            onError?: (e: { data: number }) => void;
          };
        },
      ) => YTPlayerInstance;
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<void> | null = null;
function ensureYouTubeIframeApi(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (window.YT?.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<void>((resolve) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevReady?.();
      resolve();
    };
    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      document.head.appendChild(script);
    }
  });
  return ytApiPromise;
}

export function PlaylistPanel({
  playlist,
  error,
  clockOffsetMs = 0,
  isAdmin = false,
  onAdd,
  onAddMany,
  onControl,
  onRemove,
  onMove,
  onClear,
  onShuffle,
  onEnded,
  joined,
  onJoin,
  onLeave,
  background = false,
  onOpen,
  dockHost = null,
  onShowVideo,
  listeners,
  reactionLayer,
  reactions,
}: PlaylistPanelProps) {
  const [urlInput, setUrlInput] = useState('');
  const [searchResults, setSearchResults] = useState<MediaSearchResult[]>([]);
  const [preview, setPreview] = useState<PlaylistPreview | null>(null);
  const [savedReloadKey, setSavedReloadKey] = useState(0);
  const [spotifyPreview, setSpotifyPreview] = useState<SpotifyPreview | null>(null);
  const [savingPreview, setSavingPreview] = useState(false);
  const [pendingVideoUrl, setPendingVideoUrl] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [audioOnlyRelay, setAudioOnlyRelay] = useState(false);
  // Slider position on the perceptual curve (remembered per browser); the player gets the gain.
  const listening = useListeningPrefs();
  const volume = listening.playlistVolume;
  const setVolume = useCallback((next: number) => updateListeningPrefs({ playlistVolume: next }), []);
  const duck = useDuckFactor(listening.duckMedia);
  const playerGain = sliderToGain(volume) * duck;
  const [muted, setMuted] = useState(false);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [skipNotice, setSkipNotice] = useState<string | null>(null);
  const currentTitleRef = useRef<string | null>(null);
  const [displayPosSec, setDisplayPosSec] = useState(() =>
    computeExpectedPosition(
      playlist.positionSec,
      playlist.isPlaying,
      playlist.updatedAtMs,
      Date.now() + clockOffsetMs,
    ),
  );
  const [durationSec, setDurationSec] = useState(0);
  // El reloj de posición solo se ve en el panel abierto: en segundo plano o con la ventana oculta
  // no hace falta repintar el panel cada segundo (la corrección de deriva sigue igual).
  const windowVisible = useAppWindowVisible();
  const showsClock = !background && windowVisible;

  const sectionRef = useRef<HTMLElement | null>(null);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const ytHostRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayerInstance | null>(null);
  const ytReadyRef = useRef(false);
  const lastLoadedVideoIdRef = useRef<string | null>(null);
  // Se incrementa al destruir el player: invalida callbacks tardíos (onReady) de players viejos.
  const ytGenerationRef = useRef(0);

  const currentItem = playlist.queue[playlist.currentIndex] ?? null;
  const [queueQuery, setQueueQuery] = useState('');
  // Callbacks estables para la cola memoizada: el panel se repinta cada segundo por el reloj.
  const queueHandlersRef = useRef({ onMove, onRemove, onControl });
  queueHandlersRef.current = { onMove, onRemove, onControl };
  const queueMove = useCallback((id: string | number, to: number) => queueHandlersRef.current.onMove(id, to), []);
  const queueRemove = useCallback((id: string | number) => queueHandlersRef.current.onRemove(id), []);
  const queueSelect = useCallback((index: number) => queueHandlersRef.current.onControl('select', { index }), []);
  const bumpSaved = useCallback(() => setSavedReloadKey((k) => k + 1), []);
  const currentItemIdRef = useRef<string | number | null>(null);
  currentItemIdRef.current = currentItem ? currentItem.id : null;
  currentTitleRef.current = currentItem?.title ?? null;
  useEffect(() => {
    if (!skipNotice) return;
    const t = window.setTimeout(() => setSkipNotice(null), 7000);
    return () => window.clearTimeout(t);
  }, [skipNotice]);
  const onEndedRef = useRef(onEnded);
  onEndedRef.current = onEnded;
  // Depende solo de la URL: reordenar la cola (objeto nuevo, misma pista) no recalcula nada.
  const currentUrl = currentItem ? currentItem.url : null;
  const hasCurrentItem = currentItem !== null;
  const mediaInfo = useMemo(() => (currentUrl ? classifyMediaUrl(currentUrl) : null), [currentUrl]);

  const useDirectRelay = Boolean(currentItem && audioOnlyRelay);
  const isYouTubeClientMode = Boolean(!useDirectRelay && mediaInfo?.kind === 'youtube');
  // Hay imagen que enseñar: iframe de YouTube o <video> directo (no audio ni relay solo audio).
  const showsVideo = Boolean(joined && currentItem && !useDirectRelay && mediaInfo?.kind !== 'audio');
  // Mini reproductor: fuera de la vista playlist, el mismo panel (sin remontar el reproductor)
  // se recoloca en la esquina y solo enseña el vídeo. «Ocultar vídeo» lo devuelve fuera de
  // pantalla sin cortar el sonido; se restablece al volver a la vista playlist. En el móvil empieza
  // oculto: un vídeo flotante tapa el chat y la barra inferior ya tiene los controles («Mostrar vídeo»).
  const narrow = useNarrowScreen();
  const [miniHidden, setMiniHidden] = useState(isNarrowScreen);
  useEffect(() => {
    if (!background) setMiniHidden(isNarrowScreen());
  }, [background]);
  const miniActive = background && showsVideo && !miniHidden;
  const miniBarRef = useRef<HTMLDivElement | null>(null);
  // Proporción real del <video> directo cuando se conoce; YouTube no la expone: 16:9.
  const [videoAspect, setVideoAspect] = useState(DEFAULT_ASPECT);
  useEffect(() => {
    setVideoAspect(DEFAULT_ASPECT);
  }, [currentUrl, audioOnlyRelay]);

  const syncDirectMedia = useCallback(
    (forceSeek = false) => {
      const el = mediaRef.current;
      if (!el || !hasCurrentItem) return;

      const expected = computeExpectedPosition(
        playlist.positionSec,
        playlist.isPlaying,
        playlist.updatedAtMs,
        Date.now() + clockOffsetMs,
      );

      if (forceSeek || shouldCorrectDrift(el.currentTime || 0, expected, 1.5)) {
        try {
          el.currentTime = expected;
        } catch {
          // Ignore seek before metadata ready
        }
      }

      if (playlist.isPlaying) {
        if (el.paused) {
          const playResult = el.play?.();
          if (playResult && typeof playResult.catch === 'function') {
            playResult.catch(() => setAutoplayBlocked(true));
          }
        }
      } else if (!el.paused) {
        el.pause?.();
      }
    },
    [hasCurrentItem, playlist.isPlaying, playlist.positionSec, playlist.updatedAtMs, clockOffsetMs],
  );

  const syncYouTubePlayer = useCallback(
    (forceSeek = false) => {
      const player = ytPlayerRef.current;
      if (!player || !ytReadyRef.current || !mediaInfo?.youtubeId) return;

      const expected = computeExpectedPosition(
        playlist.positionSec,
        playlist.isPlaying,
        playlist.updatedAtMs,
        Date.now() + clockOffsetMs,
      );

      if (lastLoadedVideoIdRef.current !== mediaInfo.youtubeId) {
        lastLoadedVideoIdRef.current = mediaInfo.youtubeId;
        if (playlist.isPlaying) {
          player.loadVideoById(mediaInfo.youtubeId, expected);
        } else {
          player.cueVideoById(mediaInfo.youtubeId, expected);
        }
        return;
      }

      const current = player.getCurrentTime?.() ?? 0;
      if (forceSeek || shouldCorrectDrift(current, expected, 1.5)) {
        player.seekTo(expected, true);
      }

      if (playlist.isPlaying) {
        player.playVideo();
      } else {
        player.pauseVideo();
      }
    },
    [mediaInfo?.youtubeId, playlist.isPlaying, playlist.positionSec, playlist.updatedAtMs, clockOffsetMs],
  );

  // Siempre la última versión: los callbacks del player de YouTube (onReady) viven más que un render.
  const syncYouTubePlayerRef = useRef(syncYouTubePlayer);
  syncYouTubePlayerRef.current = syncYouTubePlayer;

  const applyVolume = useCallback(() => {
    const el = mediaRef.current;
    if (el) {
      el.volume = Math.min(1, Math.max(0, playerGain));
      el.muted = muted;
    }
    const yt = ytPlayerRef.current;
    if (yt && ytReadyRef.current) {
      try {
        yt.setVolume?.(youtubeVolumeFromGain(playerGain));
        if (muted || volume === 0) {
          yt.mute?.();
        } else {
          yt.unMute?.();
        }
      } catch {
        // Ignore if YT player is tearing down
      }
    }
  }, [playerGain, volume, muted]);
  const applyVolumeRef = useRef(applyVolume);
  applyVolumeRef.current = applyVolume;

  // Pantalla completa propia del panel (no la del iframe de YouTube) para poder mostrar u
  // ocultar la cola, la búsqueda y los controles compartidos encima del video.
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fsShow, setFsShow] = useState({ queue: false, search: false, controls: true });
  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(sectionRef.current) && getFullscreenElement() === sectionRef.current);
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
    };
  }, []);
  useEffect(() => {
    if (background && isFullscreen) exitDocumentFullscreen();
  }, [background, isFullscreen]);
  const toggleFullscreen = () => {
    if (isFullscreen) exitDocumentFullscreen();
    else requestElementFullscreen(sectionRef.current).promise?.catch(() => undefined);
  };
  // Like YouTube's own controls: the toolbar hides after a while without moving the mouse.
  const fsAutoHide = useAutoHideControls({ disabled: !isFullscreen, initialMs: 3000, idleMs: 2500 });
  // Sticker picker opened from the transport bar or from the fullscreen toolbar.
  const [reactPickerAt, setReactPickerAt] = useState<'transport' | 'toolbar' | null>(null);
  const reactCooldownSec = useCooldownSeconds(reactions?.cooldownUntil ?? 0);
  useEffect(() => {
    if (!reactions || background) setReactPickerAt(null);
  }, [reactions, background]);
  useEffect(() => {
    // Leaving or entering fullscreen moves the toolbar: close a picker opened from it.
    setReactPickerAt((at) => (at === 'toolbar' ? null : at));
  }, [isFullscreen]);
  const { hold: holdFsToolbar } = fsAutoHide;
  useEffect(() => {
    holdFsToolbar(reactPickerAt === 'toolbar');
  }, [reactPickerAt, holdFsToolbar]);
  const toggleReactPicker = (at: 'transport' | 'toolbar') => setReactPickerAt((cur) => (cur === at ? null : at));
  const renderReactPicker = () =>
    reactions && (
      <StickerPicker
        user={reactions.user}
        layout="bar"
        disabled={reactCooldownSec > 0}
        notice={reactCooldownSec > 0 ? `Espera ${reactCooldownSec} s para volver a reaccionar` : 'Un sticker cada 5 s'}
        onClose={() => setReactPickerAt(null)}
        onPick={(sticker) => {
          reactions.onReact(sticker.id);
          setReactPickerAt(null);
        }}
      />
    );
  const toggleFsPart = (part: keyof typeof fsShow) => setFsShow((prev) => ({ ...prev, [part]: !prev[part] }));
  const fsClasses = isFullscreen
    ? ` is-fullscreen${fsShow.queue ? '' : ' fs-hide-queue'}${fsShow.search ? '' : ' fs-hide-search'}${fsShow.controls ? '' : ' fs-hide-controls'}`
    : '';

  // En segundo plano la sección sigue montada pero fuera de pantalla: inert + aria-hidden
  // (React 18 no soporta el atributo `inert` de forma nativa, se aplica por DOM).
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    if (background) {
      section.setAttribute('inert', '');
    } else {
      section.removeAttribute('inert');
    }
  }, [background]);

  // Initialize YouTube IFrame Player when joined and in client YouTube mode
  useEffect(() => {
    const destroyPlayer = () => {
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // Ignore if React already unmounted the host DOM node
        }
        ytGenerationRef.current += 1;
        ytPlayerRef.current = null;
        ytReadyRef.current = false;
        lastLoadedVideoIdRef.current = null;
      }
      if (ytHostRef.current) {
        ytHostRef.current.innerHTML = '';
      }
    };

    if (!joined || !isYouTubeClientMode || !mediaInfo?.youtubeId) {
      destroyPlayer();
      return;
    }

    let cancelled = false;
    void ensureYouTubeIframeApi().then(() => {
      // Si entretanto se desconectó (o cambió el modo), no se crea nada.
      if (cancelled || !ytHostRef.current || !window.YT?.Player) return;
      if (ytPlayerRef.current) {
        syncYouTubePlayerRef.current();
        return;
      }

      const mountNode = document.createElement('div');
      mountNode.className = 'yt-player-box';
      ytHostRef.current.replaceChildren(mountNode);

      const targetId = mediaInfo.youtubeId!;
      const generation = ytGenerationRef.current;
      lastLoadedVideoIdRef.current = targetId;
      ytPlayerRef.current = new window.YT.Player(mountNode, {
        videoId: targetId,
        playerVars: {
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
          // Sin la pantalla completa propia del iframe: la del panel permite ver cola y controles.
          fs: 0,
        },
        events: {
          onReady: () => {
            // Ignora un onReady tardío de un player ya destruido (desconexión).
            if (generation !== ytGenerationRef.current) return;
            ytReadyRef.current = true;
            applyVolumeRef.current();
            syncYouTubePlayerRef.current(true);
          },
          onAutoplayBlocked: () => {
            setAutoplayBlocked(true);
          },
          onStateChange: (ev) => {
            if (ev.data === 0 && currentItemIdRef.current !== null) {
              onEndedRef.current?.(currentItemIdRef.current);
            }
          },
          onError: (ev) => {
            if (generation !== ytGenerationRef.current) return;
            // 100: removed/private; 101/150: the owner blocks embedding (copyright, region);
            // 2: bad id. None can be played here, so skip it like a finished track (the server
            // ignores duplicate reports from other listeners for the same item).
            if (![2, 100, 101, 150].includes(ev.data) || currentItemIdRef.current === null) return;
            setSkipNotice(`«${currentTitleRef.current ?? 'Video'}» está bloqueado o no se puede insertar; se salta.`);
            onEndedRef.current?.(currentItemIdRef.current);
          },
        },
      });
    });

    return () => {
      cancelled = true;
    };
  }, [joined, isYouTubeClientMode, mediaInfo?.youtubeId]);

  // Destroy YT player cleanly on unmount
  useEffect(() => {
    return () => {
      if (ytPlayerRef.current) {
        try {
          ytPlayerRef.current.destroy();
        } catch {
          // Ignore DOM cleanup errors on unmount
        }
        ytGenerationRef.current += 1;
        ytPlayerRef.current = null;
        ytReadyRef.current = false;
      }
    };
  }, []);

  useEffect(() => {
    setDurationSec(0);
    setRelayError(null);
  }, [currentItem?.id, audioOnlyRelay, joined]);

  useEffect(() => {
    if (!joined) setAutoplayBlocked(false);
  }, [joined]);

  useEffect(() => {
    applyVolume();
  }, [applyVolume, joined, currentItem?.id, audioOnlyRelay, mediaInfo?.youtubeId]);

  // Periodic drift correction and live timer readout
  useEffect(() => {
    const tick = () => {
      const expected = computeExpectedPosition(
        playlist.positionSec,
        playlist.isPlaying,
        playlist.updatedAtMs,
        Date.now() + clockOffsetMs,
      );
      if (showsClock) setDisplayPosSec(expected);
      if (!joined) return;
      if (isYouTubeClientMode) {
        const ytDur = ytPlayerRef.current?.getDuration?.() ?? 0;
        if (Number.isFinite(ytDur) && ytDur > 0) {
          setDurationSec(ytDur);
        }
        syncYouTubePlayer(false);
      } else {
        const mediaDur = mediaRef.current?.duration ?? 0;
        if (Number.isFinite(mediaDur) && mediaDur > 0) {
          setDurationSec(mediaDur);
        }
        syncDirectMedia(false);
      }
    };

    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [
    joined,
    showsClock,
    isYouTubeClientMode,
    playlist.isPlaying,
    playlist.positionSec,
    playlist.updatedAtMs,
    syncDirectMedia,
    syncYouTubePlayer,
  ]);

  const isDirectUrl = (value: string) => /^https?:\/\//i.test(value.trim());

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = urlInput.trim();
    if (!trimmed) return;

    if (isSpotifyListUrl(trimmed)) {
      setSearching(true);
      setSearchError(null);
      try {
        setSpotifyPreview(await api.getSpotifyPreview(trimmed));
        setSearchResults([]);
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : 'No se pudo leer la lista de Spotify');
      } finally {
        setSearching(false);
      }
      return;
    }

    if (isDirectUrl(trimmed) && onAddMany && extractYouTubePlaylistId(trimmed)) {
      setSearching(true);
      setSearchError(null);
      try {
        setPreview(await api.getPlaylistPreview(trimmed));
        setPendingVideoUrl(extractYouTubeId(trimmed) ? trimmed : null);
        setSearchResults([]);
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : 'No se pudo importar la playlist');
      } finally {
        setSearching(false);
      }
      return;
    }

    if (isDirectUrl(trimmed)) {
      onAdd(trimmed);
      setUrlInput('');
      setSearchResults([]);
      setSearchError(null);
      return;
    }

    setSearching(true);
    setSearchError(null);
    try {
      const results = await api.searchMedia(trimmed);
      setSearchResults(results);
      if (results.length === 0) {
        setSearchError('No se encontraron resultados en YouTube.');
      }
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Error al buscar en YouTube');
    } finally {
      setSearching(false);
    }
  };

  const closePreview = () => {
    setPreview(null);
    setPendingVideoUrl(null);
    setUrlInput('');
  };

  const addPreview = (play: boolean) => {
    if (!preview || !onAddMany) return;
    onAddMany(
      preview.tracks.map((t) => ({ url: t.url, title: t.title })),
      play,
    );
    closePreview();
  };

  const savePreview = async () => {
    if (!preview) return;
    setSavingPreview(true);
    setSearchError(null);
    try {
      await api.saveYouTubePlaylist(preview.sourceUrl);
      setSavedReloadKey((k) => k + 1);
      closePreview();
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'No se pudo guardar la playlist');
    } finally {
      setSavingPreview(false);
    }
  };

  const saveSpotify = async () => {
    if (!spotifyPreview) return;
    setSavingPreview(true);
    setSearchError(null);
    try {
      await api.saveSpotifyPlaylist(spotifyPreview.sourceUrl);
      setSavedReloadKey((k) => k + 1);
      setSpotifyPreview(null);
      setUrlInput('');
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'No se pudo guardar la lista de Spotify');
    } finally {
      setSavingPreview(false);
    }
  };

  const handleResync = () => {
    setAutoplayBlocked(false);
    if (isYouTubeClientMode) {
      syncYouTubePlayer(true);
    } else {
      syncDirectMedia(true);
    }
  };

  // Reactivar tras autoplay bloqueado o fallo del relay (se ejecuta dentro de un gesto del usuario).
  const mini = useMiniPlayerGeometry({
    active: miniActive,
    aspect: videoAspect,
    ownerRef: sectionRef,
    barRef: miniBarRef,
  });
  const miniStyle = miniActive ? mini.style : undefined;
  // Por encima de cualquier otra pantalla completa (voz, cine, Neko, pizarrón): top layer.
  // Sobre otra pantalla completa (voz, cine, Neko, pizarrón): la barra se monta dentro de ese
  // elemento (lo único interactivo para Blink) y vídeo y barra suben a la top layer. El vídeo
  // no se mueve: solo la barra, que no tiene medio que recargar.
  const fullscreenElement = useFullscreenElement();
  const miniPortalHost = miniActive ? fullscreenPortalHost(fullscreenElement, sectionRef.current) : null;
  useTopLayerWhileFullscreen(miniActive, [sectionRef, miniBarRef], miniPortalHost);

  const handleReactivate = () => {
    if (relayError) {
      setRelayError(null);
      try {
        mediaRef.current?.load?.();
      } catch {
        // Ignore: el elemento puede estar reiniciándose
      }
    }
    handleResync();
  };

  const audioProxySrc = currentItem
    ? `/api/media/audio-proxy?url=${encodeURIComponent(currentItem.url)}`
    : '';

  const attachMedia = (el: HTMLVideoElement | HTMLAudioElement | null) => {
    mediaRef.current = el;
    if (el) {
      el.volume = Math.min(1, Math.max(0, playerGain));
      el.muted = muted;
    }
  };

  const miniBarNode = (
    <div
      ref={miniBarRef}
      className={`playlist-mini-player${mini.dragging ? ' is-dragging' : ''}`}
      role="region"
      aria-label="Mini reproductor de la playlist"
      style={miniStyle}
      title="Arrastra para mover"
      {...mini.moveHandlers}
    >
      {/* Tirador de tamaño en la esquina superior izquierda del vídeo (conserva la proporción). */}
      <div
        className="playlist-mini-resize"
        role="slider"
        tabIndex={0}
        aria-label="Tamaño del mini reproductor"
        aria-valuemin={mini.widthBounds.min}
        aria-valuemax={mini.widthBounds.max}
        aria-valuenow={mini.geometry.w}
        aria-valuetext={`${mini.geometry.w} píxeles de ancho`}
        title="Arrastra o usa las flechas para cambiar el tamaño"
        {...mini.resizeHandlers}
      >
        <MoveDiagonal2 size={14} aria-hidden="true" />
      </div>
      <GripHorizontal size={16} className="playlist-mini-grip" aria-hidden="true" />
      <span className="playlist-mini-player-title" title={currentItem?.title ?? undefined}>
        {currentItem?.title}
      </span>
      <button
        type="button"
        className="icon-btn-sm"
        aria-label="Volver a la playlist"
        title="Volver a la playlist"
        onClick={() => onOpen?.()}
      >
        <Maximize2 size={16} />
      </button>
      <button
        type="button"
        className="icon-btn-sm"
        aria-label="Ocultar vídeo (la música sigue)"
        title="Ocultar vídeo (la música sigue)"
        onClick={() => setMiniHidden(true)}
      >
        <EyeOff size={16} />
      </button>
    </div>
  );

  const backgroundBar = (
    <div className="playlist-mini-bar" role="region" aria-label="Reproducción compartida en segundo plano">
      <ListMusic size={16} className="accent-icon" />
      <span className="playlist-mini-title" title={currentItem?.title ?? undefined}>
        {currentItem ? currentItem.title : 'Nada en reproducción'}
      </span>

      {autoplayBlocked && (
        <span className="playlist-mini-warn" role="status">
          Audio bloqueado por el navegador
          <button type="button" className="btn-ghost btn-xs" onClick={handleReactivate}>
            Reactivar audio
          </button>
        </span>
      )}
      {relayError && (
        <span className="playlist-mini-warn" role="alert">
          Falló el relay de audio
          <button type="button" className="btn-ghost btn-xs" onClick={handleReactivate}>
            Reintentar
          </button>
        </span>
      )}

      <div className="playlist-mini-volume">
        <button
          type="button"
          className={`icon-btn-sm ${muted || volume === 0 ? 'is-off' : ''}`}
          aria-label={muted ? 'Activar sonido de la playlist' : 'Silenciar playlist'}
          title={muted ? 'Activar sonido de la playlist' : 'Silenciar playlist'}
          onClick={() => setMuted((m) => !m)}
        >
          {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
        </button>
        <VolumeSlider
          label="Volumen de la playlist"
          value={muted ? 0 : volume}
          onChange={(next) => {
            setVolume(next);
            if (next > 0 && muted) setMuted(false);
          }}
        />
      </div>

      {/* En el móvil los textos se ocultan (styles/movil.css): el nombre accesible va en aria-label. */}
      {showsVideo && miniHidden && (
        <button
          type="button"
          className="btn-ghost btn-xs"
          aria-label="Mostrar vídeo"
          title="Mostrar vídeo"
          onClick={() => {
            setMiniHidden(false);
            onShowVideo?.();
          }}
        >
          <Eye size={13} />
          <span className="playlist-mini-label">Mostrar vídeo</span>
        </button>
      )}
      <button
        type="button"
        className="btn-ghost btn-xs"
        aria-label="Abrir playlist"
        title="Abrir playlist"
        onClick={() => onOpen?.()}
      >
        <ExternalLink size={13} />
        <span className="playlist-mini-label">Abrir playlist</span>
      </button>
      <button
        type="button"
        className="btn-ghost btn-xs playlist-mini-leave"
        aria-label="Desconectar de la playlist"
        title="Desconectar de la playlist"
        onClick={onLeave}
      >
        <LogOut size={13} />
        <span className="playlist-mini-label">Desconectar de la playlist</span>
      </button>
    </div>
  );

  return (
    <>
    <section
      ref={sectionRef}
      className={`panel-stage${background ? ' is-background' : ''}${miniActive ? ' is-mini' : ''}${fsClasses}`}
      aria-label="Playlist sincronizada"
      aria-hidden={background ? true : undefined}
      style={miniStyle}
      {...(isFullscreen ? fsAutoHide.handlers : {})}
    >
      <header className="stage-header">
        <div className="stage-title">
          <ListMusic size={20} className="accent-icon" />
          <h2>Playlist sincronizada</h2>
          <span className="pill-quality">
            {useDirectRelay ? 'Relay solo audio · ~160 kbps' : 'Sync cliente · 0 Mbps subida'}
          </span>
        </div>

        <div className="stage-actions">
          {listeners && (
            <>
              <PlaylistListeners listeners={listeners} />
              <span className="toolbar-sep" aria-hidden="true" />
            </>
          )}
          <label className="switch-field" title="El servidor reproduce solo el audio, sin anuncios">
            <input
              type="checkbox"
              role="switch"
              className="ui-switch"
              aria-label="Modo solo audio (servidor, sin anuncios)"
              checked={audioOnlyRelay}
              onChange={(e) => setAudioOnlyRelay(e.target.checked)}
            />
            <Headphones size={15} aria-hidden="true" />
            <span>
              Solo audio<span className="switch-text-long"> (sin anuncios)</span>
            </span>
          </label>

          <span className="toolbar-sep" aria-hidden="true" />

          <div className="btn-group" role="group" aria-label="Opciones de la playlist">
            <button
              type="button"
              className="btn-ghost btn-sm"
              title="Ver el reproductor en pantalla completa"
              aria-label="Pantalla completa"
              onClick={toggleFullscreen}
            >
              <Maximize2 size={14} />
              <span>Pantalla completa</span>
            </button>

            {joined && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                title="Desconectar de la playlist"
                aria-label="Desconectar de la playlist"
                onClick={onLeave}
              >
                <LogOut size={14} />
                <span>Salir</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {(error || (joined && relayError) || searchError) && (
        <div className="alert-banner" role="alert">
          {error ?? (joined ? relayError : null) ?? searchError}
        </div>
      )}

      {joined && skipNotice && (
        <div className="warn-banner" role="status">
          {skipNotice}
          <button type="button" className="btn-ghost btn-xs" onClick={() => setSkipNotice(null)}>
            Cerrar
          </button>
        </div>
      )}

      {joined && autoplayBlocked && (
        <div className="warn-banner" role="status">
          El navegador bloqueó la reproducción automática.
          <button type="button" className="btn-ghost btn-xs" onClick={handleResync}>
            Activar audio sincronizado
          </button>
        </div>
      )}

      <div className="playlist-toolbar">
        <div className="playlist-search-row">
          <form className="playlist-add-form" onSubmit={(e) => void handleAdd(e)}>
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder={narrow ? 'Busca o pega un enlace' : 'Busca una canción/video en YouTube o pega una URL...'}
              aria-label="Buscar en YouTube o pegar un enlace"
            />
            <button type="submit" className="btn-primary" disabled={searching}>
              {isDirectUrl(urlInput) ? <Plus size={16} /> : <Search size={16} />}
              {searching ? 'Buscando...' : isDirectUrl(urlInput) ? 'Añadir' : 'Buscar'}
            </button>
          </form>
          {onAddMany && <SavedPlaylists onAddMany={onAddMany} reloadKey={savedReloadKey} />}
        </div>

        {spotifyPreview && (
          <SpotifyImportCard
            preview={spotifyPreview}
            saving={savingPreview}
            onSave={() => void saveSpotify()}
            onCancel={() => {
              setSpotifyPreview(null);
              setUrlInput('');
            }}
          />
        )}

        {preview && (
          <PlaylistImportCard
            preview={preview}
            onAddAll={() => addPreview(false)}
            onAddTrack={(t) => onAdd(t.url, t.title)}
            onPlayAll={() => addPreview(true)}
            onCancel={closePreview}
            onSave={() => void savePreview()}
            saving={savingPreview}
            onOnlyVideo={
              pendingVideoUrl
                ? () => {
                    onAdd(pendingVideoUrl);
                    closePreview();
                  }
                : undefined
            }
          />
        )}

        {searchResults.length > 0 && (
          <MediaSearchResults
            results={searchResults}
            actionLabel="Añadir"
            onClose={() => setSearchResults([])}
            onChoose={(item) => {
              onAdd(item.url, item.title);
              setSearchResults([]);
              setUrlInput('');
            }}
          />
        )}
      </div>

      <div className="playlist-body">
        <div className="player-column">
          <div className="player-frame">
            {!joined ? (
              <div key="join" className="player-join">
                <EmptyState
                  art="vinyl"
                  title="Súbete a la pista"
                  description="Únete para escuchar la playlist en sincronía con el resto. Mientras no te unas, no se reproduce nada en este dispositivo."
                  actions={
                    <button type="button" className="btn-primary" onClick={onJoin}>
                      <LogIn size={16} />
                      Unirse a la reproducción
                    </button>
                  }
                />
              </div>
            ) : !currentItem ? (
              <EmptyState
                art="blank-tape"
                title="Cinta en blanco"
                description="Busca una canción o pega un enlace de YouTube, Spotify o audio directo para que suene para todos a la vez."
              />
            ) : useDirectRelay ? (
              <div
                className={`audio-relay-card ${extractYouTubeId(currentItem.url) ? 'has-cover' : ''}`}
              >
                {extractYouTubeId(currentItem.url) ? (
                  <>
                    <img
                      src={`https://i.ytimg.com/vi/${extractYouTubeId(currentItem.url)}/hqdefault.jpg`}
                      alt={currentItem.title}
                      className="audio-cover-full"
                    />
                    <div className="audio-cover-overlay">
                      <span className="pill-quality">Solo audio · Sin anuncios</span>
                      <h3>{currentItem.title}</h3>
                    </div>
                  </>
                ) : (
                  <>
                    <Headphones size={36} className="accent-icon" />
                    <h3>{currentItem.title}</h3>
                    <p>Reproduciendo stream de audio ligero desde el servidor</p>
                  </>
                )}
                <audio
                  ref={attachMedia}
                  src={audioProxySrc}
                  preload="auto"
                  onLoadedMetadata={() => syncDirectMedia(true)}
                  onEnded={() => onEnded?.(currentItem.id)}
                  onError={() =>
                    setRelayError(
                      'El relay de audio en servidor no está disponible o falló. Desactiva el modo solo audio para usar reproducción directa.',
                    )
                  }
                />
              </div>
            ) : isYouTubeClientMode ? (
              <div key="yt" ref={ytHostRef} className="yt-player-host" />
            ) : mediaInfo?.kind === 'audio' ? (
              <div className="audio-relay-card">
                <Headphones size={36} className="accent-icon" />
                <h3>{currentItem.title}</h3>
                <audio
                  ref={attachMedia}
                  src={currentItem.url}
                  controls
                  onLoadedMetadata={() => syncDirectMedia(true)}
                  onEnded={() => onEnded?.(currentItem.id)}
                />
              </div>
            ) : (
              <video
                ref={attachMedia}
                src={
                  mediaInfo?.kind === 'tiktok'
                    ? `/api/media/video-proxy?url=${encodeURIComponent(currentItem.url)}`
                    : currentItem.url
                }
                controls
                className="direct-video"
                onLoadedMetadata={(e) => {
                  const { videoWidth, videoHeight } = e.currentTarget;
                  if (videoWidth > 0 && videoHeight > 0) {
                    setVideoAspect(Math.min(2.5, Math.max(0.5, videoWidth / videoHeight)));
                  }
                  syncDirectMedia(true);
                }}
                onEnded={() => onEnded?.(currentItem.id)}
              />
            )}
            {reactionLayer}
            {isFullscreen && (
              // The YouTube iframe swallows mouse moves; this strip over the top of the video
              // still notices them so the toolbar can reappear.
              <div className="playlist-fs-hotzone" aria-hidden="true" onPointerMove={fsAutoHide.handlers.onPointerMove} />
            )}
            {isFullscreen && (
              <div
                className={`playlist-fs-toolbar${fsAutoHide.visible ? '' : ' is-hidden'}`}
                role="toolbar"
                aria-label="Opciones de pantalla completa"
                onPointerEnter={() => fsAutoHide.hold(true)}
                onPointerLeave={() => fsAutoHide.hold(false)}
              >
                <button
                  type="button"
                  className={`btn-ghost btn-xs${fsShow.queue ? ' active' : ''}`}
                  aria-pressed={fsShow.queue}
                  onClick={() => toggleFsPart('queue')}
                >
                  <ListOrdered size={14} /> Cola
                </button>
                <button
                  type="button"
                  className={`btn-ghost btn-xs${fsShow.search ? ' active' : ''}`}
                  aria-pressed={fsShow.search}
                  onClick={() => toggleFsPart('search')}
                >
                  <Search size={14} /> Búsqueda
                </button>
                <button
                  type="button"
                  className={`btn-ghost btn-xs${fsShow.controls ? ' active' : ''}`}
                  aria-pressed={fsShow.controls}
                  onClick={() => toggleFsPart('controls')}
                >
                  <SlidersHorizontal size={14} /> Controles
                </button>
                {reactions && (
                  <span className="playlist-fs-react">
                    <StreamReactionButton
                      pickerOpen={reactPickerAt === 'toolbar'}
                      cooldownSec={reactCooldownSec}
                      onToggle={() => toggleReactPicker('toolbar')}
                    />
                  </span>
                )}
                <button type="button" className="btn-ghost btn-xs" aria-label="Salir de pantalla completa" onClick={toggleFullscreen}>
                  <Minimize2 size={14} />
                </button>
              </div>
            )}
          </div>

          {reactPickerAt !== null && (
            <div className="playlist-picker-bar">
              {renderReactPicker()}
            </div>
          )}

          <div className="transport-bar">
            <div className="transport-buttons">
              <button
                type="button"
                className="icon-btn"
                aria-label="Anterior"
                onClick={() => onControl('prev')}
                disabled={playlist.queue.length === 0}
              >
                <SkipBack size={16} />
              </button>
              <button
                type="button"
                className="btn-primary"
                aria-label={playlist.isPlaying ? 'Pausar' : 'Reproducir'}
                disabled={!currentItem}
                onClick={() =>
                  onControl(playlist.isPlaying ? 'pause' : 'play', {
                    positionSec: Math.floor(displayPosSec),
                  })
                }
              >
                {playlist.isPlaying ? <Pause size={16} /> : <Play size={16} />}
                <span className="transport-label">{playlist.isPlaying ? 'Pausar' : 'Reproducir'}</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="Siguiente"
                onClick={() => onControl('next')}
                disabled={playlist.queue.length === 0}
              >
                <SkipForward size={16} />
              </button>
              {joined && (
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={handleResync}
                  disabled={!currentItem}
                  aria-label="Resincronizar"
                  title="Forzar resincronización con el servidor"
                >
                  <RefreshCw size={14} />
                  <span className="transport-label">Resincronizar</span>
                </button>
              )}
            </div>

            <div className="transport-seek">
              <span className="time-code">{formatTimeSec(displayPosSec)}</span>
              <input
                type="range"
                aria-label="Posición de reproducción"
                min={0}
                max={durationSec > 0 ? Math.ceil(durationSec) : Math.max(300, Math.ceil(displayPosSec + 60))}
                value={Math.floor(displayPosSec)}
                disabled={!currentItem}
                onChange={(e) => {
                  const pos = Number(e.target.value);
                  setDisplayPosSec(pos);
                  onControl('seek', { positionSec: pos });
                }}
              />
              {durationSec > 0 && (
                <span className="time-code">{formatTimeSec(durationSec)}</span>
              )}
            </div>

            {joined && (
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
                label="Volumen del reproductor"
                value={muted ? 0 : volume}
                onChange={(next) => {
                  setVolume(next);
                  if (next > 0 && muted) setMuted(false);
                }}
              />
            </div>
            )}
            {reactions && (
              <span className="sticker-react-anchor playlist-react-anchor">
                <StreamReactionButton
                  pickerOpen={reactPickerAt === 'transport'}
                  cooldownSec={reactCooldownSec}
                  onToggle={() => toggleReactPicker('transport')}
                />
              </span>
            )}
          </div>
        </div>

        <aside className="queue-column" aria-label="Cola de reproducción">
          <div className="queue-top">
            <div className="section-header">
              <span className="section-label">Cola ({playlist.queue.length})</span>
              <span className="queue-header-actions">
                {playlist.queue.length > 0 && (
                  <SaveQueueButton queue={playlist.queue} onSaved={bumpSaved} />
                )}
                {onShuffle && playlist.queue.length > 1 && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    aria-label="Revolver la cola"
                    title="Mezclar toda la cola; la canción actual sigue sonando"
                    onClick={onShuffle}
                  >
                    <Shuffle size={13} /> Revolver
                  </button>
                )}
                {isAdmin && onClear && playlist.queue.length > 0 && (
                  <button type="button" className="btn-ghost btn-xs" onClick={onClear}>
                    Vaciar
                  </button>
                )}
              </span>
            </div>
            {playlist.queue.length > 1 && (
              <label className="queue-filter">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={queueQuery}
                  placeholder="Buscar en la cola"
                  aria-label="Buscar en la cola por título o artista"
                  onChange={(e) => setQueueQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && queueQuery) {
                      e.stopPropagation();
                      setQueueQuery('');
                    }
                  }}
                />
                {queueQuery && (
                  <button type="button" className="icon-btn-sm" aria-label="Borrar la búsqueda de la cola" onClick={() => setQueueQuery('')}>
                    <X size={14} />
                  </button>
                )}
              </label>
            )}
          </div>
          {playlist.queue.length === 0 ? (
            <EmptyState
              art="blank-tape"
              compact
              title="Cola vacía"
              description="La cola está vacía. Graba la primera canción desde la barra de búsqueda."
            />
          ) : (
            <QueueList
              queue={playlist.queue}
              currentIndex={playlist.currentIndex}
              query={playlist.queue.length > 1 ? queueQuery : ''}
              onMove={queueMove}
              onSelect={queueSelect}
              onRemove={queueRemove}
              onSavedChange={bumpSaved}
            />
          )}
        </aside>
      </div>
    </section>

    {/* Controles del mini reproductor: hermanos de la sección, que sigue inert (así un clic en
        el vídeo no lo pausa solo aquí y no se pierde la sincronía con la sala). Sobre otra
        pantalla completa se montan DENTRO de ese elemento: Blink deja inert todo lo demás. */}
    {miniActive && (miniPortalHost ? createPortal(miniBarNode, miniPortalHost) : miniBarNode)}

    {/* Barra en segundo plano: hermana de la sección (fuera del contenedor oculto). En el móvil va
        dentro del cajón de canales, encima de la tarjeta del usuario, y deja libre el pie del chat. */}
    {background && joined && (dockHost && narrow ? createPortal(backgroundBar, dockHost) : backgroundBar)}
    </>
  );
}
