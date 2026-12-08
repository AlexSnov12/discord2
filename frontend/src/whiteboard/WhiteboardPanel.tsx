import './excalidrawAssets.js';
import '@excalidraw/excalidraw/index.css';
import './whiteboard.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaptureUpdateAction, Excalidraw, MainMenu, exportToBlob } from '@excalidraw/excalidraw';
import { Download, Maximize2, PenTool, Trash2 } from 'lucide-react';
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  Collaborator,
  ExcalidrawImperativeAPI,
  SocketId,
} from '@excalidraw/excalidraw/types';
import type { User } from '../types/discord.js';
import { Avatar } from '../components/Avatar.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import type { WhiteboardWsMessage } from '../state/useRoomStore.js';
import { feedback } from '../utils/feedback.js';
import {
  VersionTracker,
  batchBySize,
  blobToDataUrl,
  cursorColor,
  dataUrlToBlob,
  imageFileIds,
  mergeRemote,
  throttle,
  type SyncElement,
} from './whiteboardSync.js';

/** Keep each frame well under the server's 256 KB WebSocket limit. */
const MAX_BATCH_BYTES = 180 * 1024;
const MAX_BATCH_COUNT = 400;
const SEND_EVERY_MS = 80;
const CURSOR_EVERY_MS = 60;
const CURSOR_IDLE_MS = 10_000;
/** Someone counts as "drawing" for this long after their last change or pressed pointer. */
const DRAWING_MS = 1500;
/** Most avatars shown in the header before "+N". */
const MAX_AVATARS = 4;
/**
 * Canvas background. Excalidraw's dark theme inverts the canvas (invert 93% + hue-rotate),
 * so this light value is what renders as Mixtape's --mx-hormigon (#19191c). The tint is
 * on purpose: invert + hue-rotate(180deg) keeps the hue, so a bluish grey stays bluish.
 */
const VIEW_BACKGROUND = '#f3f3f7';
/** Element types the server refuses (embeds load arbitrary sites): never sent. */
const LOCAL_ONLY_TYPES = new Set(['embeddable', 'iframe']);

export interface WhiteboardPanelProps {
  user: User | null;
  wsStatus: string;
  subscribe: (listener: (msg: WhiteboardWsMessage) => void) => () => void;
  send: (msg: WhiteboardWsMessage) => boolean;
}

type Peer = { id: number; username: string; avatarUrl?: string | null };
type SceneElement = SyncElement & Record<string, unknown>;

export function fileUrl(id: string): string {
  return `/api/whiteboard/files/${encodeURIComponent(id)}`;
}

/**
 * Pizarrón: shared Excalidraw canvas. Elements sync through `whiteboard:*` WebSocket messages
 * (the server merges by version and persists them); pasted images go to
 * PUT /api/whiteboard/files/:id and peers download them by id.
 */
export default function WhiteboardPanel({ user, wsStatus, subscribe, send }: WhiteboardPanelProps) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const peerIdsRef = useRef<Set<Peer['id']> | null>(null);
  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);
  const tracker = useRef(new VersionTracker());
  /** File ids the server already has (uploaded by us or downloaded from it). */
  const serverFiles = useRef(new Set<string>());
  const uploading = useRef(new Set<string>());
  const downloading = useRef(new Set<string>());
  const failedUploads = useRef(new Set<string>());
  const collaborators = useRef(new Map<SocketId, Collaborator>());
  const lastSeen = useRef(new Map<string, number>());
  const isAdmin = user?.role === 'admin';
  const frameRef = useRef<HTMLDivElement | null>(null);
  const lastDrawAt = useRef(new Map<number, number>());
  const [drawingIds, setDrawingIds] = useState<number[]>([]);
  const [exporting, setExporting] = useState(false);

  /** Recomputes who is drawing right now (only re-renders when the list changes). */
  const refreshDrawing = useCallback(() => {
    const now = Date.now();
    const ids = [...lastDrawAt.current]
      .filter(([, at]) => now - at < DRAWING_MS)
      .map(([id]) => id)
      .sort((a, b) => a - b);
    setDrawingIds((prev) => (prev.length === ids.length && prev.every((v, i) => v === ids[i]) ? prev : ids));
  }, []);
  const markDrawing = useCallback(
    (userId: unknown) => {
      if (typeof userId !== 'number' || userId === user?.id) return;
      lastDrawAt.current.set(userId, Date.now());
      refreshDrawing();
    },
    [refreshDrawing, user?.id],
  );

  const toast = useCallback(
    (message: string) => api?.setToast({ message, duration: 4000, closable: true }),
    [api],
  );

  // ---- outgoing ------------------------------------------------------------
  const sendChanges = useMemo(
    () =>
      throttle(() => {
        if (!api || !readyRef.current) return;
        const elements = api.getSceneElementsIncludingDeleted() as unknown as SceneElement[];
        const changed = tracker.current.changes(elements).filter((el) => {
          if (LOCAL_ONLY_TYPES.has(String(el.type))) return false;
          // An image is shared once its file is on the server, so peers can always load it.
          if (el.type === 'image' && !el.isDeleted && typeof el.fileId === 'string') {
            return serverFiles.current.has(el.fileId);
          }
          return true;
        });
        if (changed.length === 0) return;
        for (const batch of batchBySize(changed, MAX_BATCH_BYTES, MAX_BATCH_COUNT)) {
          if (!send({ type: 'whiteboard:update', elements: batch })) return; // offline: resent after rejoin
          tracker.current.markKnown(batch);
        }
      }, SEND_EVERY_MS),
    [api, send],
  );

  const sendCursor = useMemo(
    () =>
      throttle((x: number, y: number, button: 'up' | 'down', tool: 'pointer' | 'laser') => {
        send({ type: 'whiteboard:cursor', x, y, button, tool });
      }, CURSOR_EVERY_MS),
    [send],
  );

  useEffect(() => () => {
    sendChanges.flush();
    sendCursor.cancel();
  }, [sendChanges, sendCursor]);

  const uploadFiles = useCallback(
    (elements: readonly SceneElement[], files: BinaryFiles) => {
      for (const id of imageFileIds(elements)) {
        if (serverFiles.current.has(id) || uploading.current.has(id) || failedUploads.current.has(id)) continue;
        const file = files[id];
        if (!file?.dataURL) continue; // a remote image still downloading
        const blob = dataUrlToBlob(file.dataURL);
        if (!blob) continue;
        uploading.current.add(id);
        void fetch(fileUrl(id), {
          method: 'PUT',
          credentials: 'include',
          headers: { 'content-type': blob.type || 'application/octet-stream' },
          body: blob,
        })
          .then(async (res) => {
            if (res.ok) {
              serverFiles.current.add(id);
              sendChanges();
              return;
            }
            failedUploads.current.add(id);
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            toast(
              res.status === 413
                ? 'La imagen es demasiado grande para el pizarrón'
                : res.status === 409
                  ? 'El pizarrón ya tiene el máximo de imágenes'
                  : res.status === 415
                    ? 'Solo se admiten imágenes PNG, JPG, WebP o GIF'
                    : `No se pudo subir la imagen${body?.error ? `: ${body.error}` : ''}`,
            );
          })
          .catch(() => toast('No se pudo subir la imagen (sin conexión)'))
          .finally(() => uploading.current.delete(id));
      }
    },
    [sendChanges, toast],
  );

  // ---- incoming ------------------------------------------------------------
  const downloadFiles = useCallback(
    (elements: readonly SceneElement[]) => {
      if (!api) return;
      const have = api.getFiles();
      for (const id of imageFileIds(elements)) {
        if (have[id] || downloading.current.has(id)) continue;
        downloading.current.add(id);
        const attempt = async (n: number): Promise<void> => {
          const res = await fetch(fileUrl(id), { credentials: 'include' });
          if (!res.ok) {
            if (n < 4 && (res.status === 404 || res.status >= 500)) {
              await new Promise((r) => setTimeout(r, 800 * 2 ** n));
              return attempt(n + 1);
            }
            return;
          }
          const blob = await res.blob();
          const dataURL = (await blobToDataUrl(blob)) as BinaryFileData['dataURL'];
          serverFiles.current.add(id);
          api.addFiles([
            { id: id as BinaryFileData['id'], dataURL, mimeType: blob.type as BinaryFileData['mimeType'], created: Date.now() },
          ]);
        };
        void attempt(0)
          .catch(() => undefined)
          .finally(() => downloading.current.delete(id));
      }
    },
    [api],
  );

  const applyRemote = useCallback(
    (remote: SceneElement[], replace: boolean) => {
      if (!api) return;
      const appState = api.getAppState();
      const editingId = appState.editingTextElement?.id ?? appState.newElement?.id ?? null;
      const local = api.getSceneElementsIncludingDeleted() as unknown as SceneElement[];
      const next = replace && local.length === 0 ? remote : mergeRemote(local, remote, editingId);
      tracker.current.markKnown(remote);
      api.updateScene({
        elements: next as unknown as Parameters<ExcalidrawImperativeAPI['updateScene']>[0]['elements'],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      downloadFiles(remote);
    },
    [api, downloadFiles],
  );

  const refreshCollaborators = useCallback(() => {
    api?.updateScene({ collaborators: new Map(collaborators.current) });
  }, [api]);

  useEffect(() => {
    if (!api) return;
    return subscribe((msg) => {
      switch (msg.type) {
        case 'whiteboard:snapshot': {
          tracker.current.reset();
          applyRemote((msg.elements as SceneElement[]) ?? [], true);
          readyRef.current = true;
          setReady(true);
          sendChanges(); // anything drawn while offline
          break;
        }
        case 'whiteboard:update': {
          const elements = (msg.elements as SceneElement[]) ?? [];
          applyRemote(elements, false);
          markDrawing(msg.userId);
          if (msg.cleared === true) {
            toast('Un administrador vació el pizarrón');
            feedback('boardCleared');
          }
          break;
        }
        case 'whiteboard:cursor': {
          const key = String(msg.userId) as SocketId;
          if (typeof msg.x !== 'number' || typeof msg.y !== 'number') break;
          lastSeen.current.set(key, Date.now());
          if (msg.button === 'down') markDrawing(msg.userId);
          collaborators.current.set(key, {
            id: key,
            socketId: key,
            username: String(msg.username ?? ''),
            pointer: { x: msg.x, y: msg.y, tool: msg.tool === 'laser' ? 'laser' : 'pointer' },
            button: msg.button === 'down' ? 'down' : 'up',
            color: cursorColor(Number(msg.userId) || 0),
          });
          refreshCollaborators();
          break;
        }
        case 'whiteboard:peers': {
          const list = Array.isArray(msg.users) ? (msg.users as Peer[]) : [];
          // Someone else opened the board (not the first list after joining).
          if (peerIdsRef.current && list.some((p) => p.id !== user?.id && !peerIdsRef.current!.has(p.id))) {
            feedback('boardPeer');
          }
          peerIdsRef.current = new Set(list.map((p) => p.id));
          setPeers(list);
          const present = new Set(list.map((p) => String(p.id)));
          let changed = false;
          for (const key of collaborators.current.keys()) {
            if (!present.has(key)) {
              collaborators.current.delete(key);
              changed = true;
            }
          }
          if (changed) refreshCollaborators();
          break;
        }
        case 'error': {
          if (typeof msg.message === 'string') toast(msg.message);
          break;
        }
      }
    });
  }, [api, subscribe, applyRemote, refreshCollaborators, sendChanges, toast, markDrawing]);

  // Load the default hand-drawn font up front: text typed before it arrives would be
  // measured with a fallback font and stay clipped (for everyone) once Excalifont loads.
  useEffect(() => {
    if (!api || typeof document === 'undefined' || !document.fonts?.load) return;
    void document.fonts.load('20px Excalifont').catch(() => undefined);
  }, [api]);

  // Join when the canvas is ready and after every reconnection; leave on unmount.
  useEffect(() => {
    if (wsStatus !== 'connected') {
      setPeers([]); // the list comes back with the rejoin
      peerIdsRef.current = null; // ...and is not announced as new arrivals
    }
    if (!api || wsStatus !== 'connected') return;
    readyRef.current = false;
    setReady(false);
    send({ type: 'whiteboard:join' });
  }, [api, wsStatus, send]);
  useEffect(() => () => void send({ type: 'whiteboard:leave' }), [send]);

  // Drop cursors of people who stopped moving.
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [key, at] of lastSeen.current) {
        if (now - at > CURSOR_IDLE_MS) {
          lastSeen.current.delete(key);
          collaborators.current.delete(key as SocketId);
          changed = true;
        }
      }
      if (changed) refreshCollaborators();
    }, 2000);
    return () => clearInterval(timer);
  }, [refreshCollaborators]);

  // Let the "drawing" badge expire.
  useEffect(() => {
    if (drawingIds.length === 0) return;
    const timer = setInterval(refreshDrawing, 500);
    return () => clearInterval(timer);
  }, [drawingIds.length, refreshDrawing]);

  const onChange = useCallback(
    (elements: readonly unknown[], _appState: AppState, files: BinaryFiles) => {
      if (!readyRef.current) return;
      uploadFiles(elements as SceneElement[], files);
      sendChanges();
    },
    [sendChanges, uploadFiles],
  );

  const clearBoard = () => {
    if (window.confirm('¿Vaciar el pizarrón para todos? Esta acción no se puede deshacer.')) {
      send({ type: 'whiteboard:clear' });
    }
  };

  const exportPng = async () => {
    if (!api || exporting) return;
    const elements = api.getSceneElements();
    if (elements.length === 0) {
      toast('El pizarrón está vacío: no hay nada que exportar');
      return;
    }
    setExporting(true);
    try {
      const blob = await exportToBlob({
        elements,
        files: api.getFiles(),
        mimeType: 'image/png',
        appState: { ...api.getAppState(), exportBackground: true, exportWithDarkMode: true },
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `pizarron-${new Date().toISOString().slice(0, 10)}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      feedback('boardExport');
    } catch {
      toast('No se pudo exportar la imagen');
      feedback('error');
    } finally {
      setExporting(false);
    }
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void frameRef.current?.requestFullscreen?.().catch(() => undefined);
  };

  const others = peers.filter((p) => p.id !== user?.id);
  const drawingNames = drawingIds
    .map((id) => peers.find((p) => p.id === id)?.username)
    .filter((name): name is string => Boolean(name));
  const online = wsStatus === 'connected';
  const connection = !online ? 'Sin conexión' : ready ? 'En directo' : 'Conectando';

  return (
    <section className="panel-stage whiteboard-stage" aria-label="Pizarrón compartido">
      <header className="stage-header">
        <div className="stage-title">
          <PenTool size={20} className="accent-icon" aria-hidden="true" />
          <h2>Pizarrón compartido</h2>
          <span
            className={`ws-pill ws-${online && ready ? 'connected' : 'connecting'}`}
            role="status"
            aria-label={`Estado del pizarrón: ${connection}`}
          >
            {connection}
          </span>
        </div>

        <div className="stage-actions">
          <div className="whiteboard-people" aria-label="Personas en el pizarrón">
            <span className="whiteboard-avatars" aria-hidden="true">
              {peers.slice(0, MAX_AVATARS).map((p) => (
                <span key={p.id} className={drawingIds.includes(p.id) ? 'is-drawing' : undefined}>
                  <Avatar src={p.avatarUrl ?? null} name={p.username} className="xs" />
                </span>
              ))}
              {peers.length > MAX_AVATARS && <span className="whiteboard-more">+{peers.length - MAX_AVATARS}</span>}
            </span>
            <span className="pill-quality whiteboard-status" role="status" aria-live="polite">
              {drawingNames.length > 0 ? (
                <>
                  <PenTool size={12} aria-hidden="true" />
                  {drawingNames.length === 1 ? `${drawingNames[0]} dibuja` : `${drawingNames.length} dibujan`}
                </>
              ) : others.length > 0 ? (
                `${peers.length} aquí`
              ) : (
                'Solo tú'
              )}
            </span>
          </div>

          <span className="toolbar-sep" aria-hidden="true" />

          <div className="btn-group" role="group" aria-label="Acciones del pizarrón">
            <button
              type="button"
              className="btn-ghost btn-sm"
              aria-label="Exportar como PNG"
              title="Exportar el pizarrón como imagen PNG"
              disabled={!ready || exporting}
              onClick={() => void exportPng()}
            >
              <Download size={14} aria-hidden="true" />
              <span>Exportar PNG</span>
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              aria-label="Pantalla completa"
              title="Pantalla completa"
              onClick={toggleFullscreen}
            >
              <Maximize2 size={14} aria-hidden="true" />
              <span>Pantalla completa</span>
            </button>
          </div>

          {isAdmin && (
            <button
              type="button"
              className="btn-danger btn-sm"
              aria-label="Vaciar el pizarrón"
              title="Borrar todo el pizarrón para todos"
              disabled={!ready}
              onClick={clearBoard}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>Vaciar</span>
            </button>
          )}
        </div>
      </header>

      {!online && ready && (
        <div className="alert-banner whiteboard-offline" role="status">
          Sin conexión: puedes seguir dibujando y los cambios se enviarán al reconectar.
        </div>
      )}

      <div ref={frameRef} className="whiteboard-frame">
        <Excalidraw
          excalidrawAPI={setApi}
          initialData={{ appState: { viewBackgroundColor: VIEW_BACKGROUND } }}
          onChange={onChange}
          onPointerUpdate={({ pointer, button }) => {
            if (readyRef.current) sendCursor(pointer.x, pointer.y, button, pointer.tool);
          }}
          isCollaborating
          theme="dark"
          langCode="es-ES"
          name="Pizarrón"
          validateEmbeddable={() => false}
          UIOptions={{
            canvasActions: {
              loadScene: false,
              saveToActiveFile: false,
              clearCanvas: false,
              export: false,
              saveAsImage: true,
              toggleTheme: null,
              changeViewBackgroundColor: false,
            },
          }}
        >
          {/* Own menu: Excalidraw's default one links to its GitHub, X and Discord. */}
          <MainMenu>
            <MainMenu.DefaultItems.SaveAsImage />
            <MainMenu.DefaultItems.SearchMenu />
            <MainMenu.DefaultItems.Help />
          </MainMenu>
        </Excalidraw>
        {!ready && (
          <div className="whiteboard-overlay">
            {online ? (
              <EmptyState
                art="tape"
                busy
                compact
                title="Conectando"
                description="Trayendo lo que ya hay dibujado…"
              />
            ) : (
              <EmptyState
                art="signal"
                compact
                title="Sin señal"
                description="Esperando a que vuelva la conexión con el servidor."
              />
            )}
          </div>
        )}
      </div>
    </section>
  );
}
