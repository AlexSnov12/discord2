import { useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Download, Maximize2, X, File as FileIcon, FileArchive, FileText, FileCode, Package } from 'lucide-react';
import { api, type ChatFileMeta } from '../api/client.js';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${i === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}

export function FileTypeIcon({ name, size = 28 }: { name: string; size?: number }) {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'xz', 'bz2', 'zst'].includes(ext)) return <FileArchive size={size} />;
  if (['pdf', 'doc', 'docx', 'odt', 'txt', 'md', 'rtf', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'csv'].includes(ext)) {
    return <FileText size={size} />;
  }
  if (['exe', 'msi', 'appimage', 'deb', 'rpm', 'dmg', 'apk'].includes(ext)) return <Package size={size} />;
  if (['js', 'ts', 'py', 'json', 'html', 'css', 'sh', 'xml', 'yml', 'yaml'].includes(ext)) return <FileCode size={size} />;
  return <FileIcon size={size} />;
}

/** Ratio for videos the server could not measure and that were never played here. */
export const FALLBACK_VIDEO_RATIO = 16 / 9;
const MAX_CACHED = 500;
/**
 * Attachment metadata and measured video ratios, per URL, for this session: coming back to a
 * channel (the chat cache keeps its messages) draws every attachment at its final size at once,
 * instead of a small card that turns into a player that then grows and pushes the reading spot.
 */
const metaCache = new Map<string, ChatFileMeta>();
const ratioCache = new Map<string, number>();

function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
}

/** Width / height to reserve for a video: server size, else the one measured before, else 16:9. */
export function videoRatioFor(url: string, meta: ChatFileMeta): number {
  if (meta.width && meta.height && meta.width > 0 && meta.height > 0) return meta.width / meta.height;
  return ratioCache.get(url) ?? FALLBACK_VIDEO_RATIO;
}

export function rememberVideoRatio(url: string, width: number, height: number) {
  if (width > 0 && height > 0) remember(ratioCache, url, width / height);
}

export function resetChatFileCachesForTests() {
  metaCache.clear();
  ratioCache.clear();
}

/** Inline player for a stored video; falls back to the download card if the browser can't play it. */
function ChatVideo({ url, meta }: { url: string; meta: ChatFileMeta }) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  // The box is fixed for this mount: a ratio learnt while loading is kept for the next one.
  const [ratio] = useState(() => videoRatioFor(url, meta));
  const [loaded, setLoaded] = useState(false);
  const streamUrl = `${url}/stream`;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (failed) return <FileDownloadCard url={url} meta={meta} />;

  return (
    <div
      className="chat-video-wrap"
      style={{ '--video-ratio': ratio } as CSSProperties}
      data-media-pending={loaded ? undefined : ''}
    >
      {/* "#t=0.1" makes browsers paint the first frame as the thumbnail. */}
      <video
        className="chat-video"
        draggable={false}
        src={`${streamUrl}#t=0.1`}
        controls
        preload="metadata"
        playsInline
        aria-label={`Vídeo ${meta.name}`}
        onLoadedMetadata={(e) => {
          rememberVideoRatio(url, e.currentTarget.videoWidth, e.currentTarget.videoHeight);
          setLoaded(true);
        }}
        onError={() => setFailed(true)}
      />
      <div className="chat-video-bar">
        <span className="chat-file-name" title={meta.name}>
          {meta.name} · {formatBytes(meta.size)}
        </span>
        <button type="button" className="icon-btn-sm" aria-label="Ver vídeo ampliado" title="Ampliar" onClick={() => setOpen(true)}>
          <Maximize2 size={14} />
        </button>
        <a className="icon-btn-sm" href={url} download={meta.name} aria-label={`Descargar ${meta.name}`} title="Descargar">
          <Download size={14} />
        </a>
      </div>
      {open &&
        createPortal(
          <div className="lightbox-overlay" role="dialog" aria-modal="true" aria-label={`Vista ampliada: ${meta.name}`}>
            <div className="lightbox-toolbar">
              <button type="button" className="lightbox-btn" onClick={() => setOpen(false)} aria-label="Cerrar" title="Cerrar (Esc)">
                <X size={16} />
              </button>
            </div>
            <div className="lightbox-stage" onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
              <video className="lightbox-video" src={streamUrl} controls autoPlay playsInline onError={() => setOpen(false)} />
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/** Attachment for a file stored on the server: inline video player or a download card. */
export function ChatFileCard({ url }: { url: string }) {
  const [meta, setMeta] = useState<ChatFileMeta | null>(() => metaCache.get(url) ?? null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    const cached = metaCache.get(url);
    if (cached) {
      setMeta(cached);
      return;
    }
    let cancelled = false;
    api
      .getChatFileMeta(url)
      .then((m) => {
        remember(metaCache, url, m);
        if (!cancelled) setMeta(m);
      })
      .catch(() => !cancelled && setMissing(true));
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (missing) return <div className="chat-image-expired">Archivo no disponible</div>;
  if (meta?.kind === 'video') return <ChatVideo url={url} meta={meta} />;
  return <FileDownloadCard url={url} meta={meta} />;
}

function FileDownloadCard({ url, meta }: { url: string; meta: ChatFileMeta | null }) {
  return (
    <div className="chat-file-card" data-media-pending={meta ? undefined : ''}>
      <span className="chat-file-icon" aria-hidden="true">
        <FileTypeIcon name={meta?.name ?? ''} />
      </span>
      <span className="chat-file-info">
        <span className="chat-file-name" title={meta?.name}>
          {meta?.name ?? 'Cargando…'}
        </span>
        <small>{meta ? `${formatBytes(meta.size)} · ${meta.folder}` : ''}</small>
      </span>
      <a className="icon-btn" href={url} download={meta?.name} aria-label={`Descargar ${meta?.name ?? 'archivo'}`} title="Descargar">
        <Download size={18} />
      </a>
    </div>
  );
}
