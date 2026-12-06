import { useEffect, useState } from 'react';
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

/** Inline player for a stored video; falls back to the download card if the browser can't play it. */
function ChatVideo({ url, meta }: { url: string; meta: ChatFileMeta }) {
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const streamUrl = `${url}/stream`;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  if (failed) return <FileDownloadCard url={url} meta={meta} />;

  return (
    <div className="chat-video-wrap">
      {/* "#t=0.1" makes browsers paint the first frame as the thumbnail. */}
      <video
        className="chat-video"
        src={`${streamUrl}#t=0.1`}
        controls
        preload="metadata"
        playsInline
        aria-label={`Vídeo ${meta.name}`}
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
  const [meta, setMeta] = useState<ChatFileMeta | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .getChatFileMeta(url)
      .then((m) => !cancelled && setMeta(m))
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
    <div className="chat-file-card">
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
