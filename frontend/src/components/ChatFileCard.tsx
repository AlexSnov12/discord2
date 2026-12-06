import { useEffect, useState } from 'react';
import { Download, File as FileIcon, FileArchive, FileText, FileCode, Package } from 'lucide-react';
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

/** Download card for a file stored on the server (never rendered inline). */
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
