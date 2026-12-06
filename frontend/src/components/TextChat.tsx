import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type FormEvent, type WheelEvent, type CSSProperties } from 'react';
import { Hash, Minus, Paperclip, Plus, Send, Smile, Star, Trash2, Upload, Users, X } from 'lucide-react';
import { api, stickerImageUrl } from '../api/client.js';
import { useChatScale } from '../utils/chatScale.js';
import { refreshStickerFavorites, setStickerFavorite, useStickerFavorites } from '../utils/stickerFavorites.js';
import { StickerPicker } from './StickerPicker.js';
import { ImageLightbox } from './ImageLightbox.js';
import { ChatFileCard, FileTypeIcon, formatBytes } from './ChatFileCard.js';
import { Avatar } from './Avatar.js';
import type { Channel, ChatMessage, PresenceUser, User } from '../types/discord.js';

interface TextChatProps {
  channel: Channel | null;
  messages: ChatMessage[];
  onlineUsers: PresenceUser[];
  wsConnected: boolean;
  currentUser?: User | null;
  onSendMessage: (channelId: number, content: string, attachmentUrl?: string) => void;
  /** Id of the signed-in user: enables deleting their own messages. */
  currentUserId?: number;
  /** Admins can delete any message. */
  isAdmin?: boolean;
  onDeleteMessage?: (messageId: number) => void;
}

interface StagedItem {
  key: number;
  file: File;
  /** Data URL preview for images (already downscaled); absent for other files. */
  preview?: string;
}

const IMAGE_TYPE = /^image\/(png|jpe?g|webp|gif)$/;
let stagedKey = 0;

/** Avatar that opens the enlarged view (same lightbox as chat images) when it has a picture. */
function ClickableAvatar({ src, name }: { src?: string | null; name: string }) {
  const [open, setOpen] = useState(false);
  if (!src) return <Avatar src={src} name={name} className="small" />;
  return (
    <>
      <button type="button" className="avatar-button" aria-label={`Ver foto de perfil de ${name}`} onClick={() => setOpen(true)}>
        <Avatar src={src} name={name} className="small" />
      </button>
      {open && <ImageLightbox src={src} alt={`Foto de perfil de ${name}`} onClose={() => setOpen(false)} />}
    </>
  );
}

function formatMessageTime(value: number | string): string {
  const normalized =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

async function prepareChatImage(file: File): Promise<string> {
  if (file.type === 'image/gif' || file.size <= 1_500_000) {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('No se pudo leer la imagen'));
      reader.readAsDataURL(file);
    });
  }

  const bitmap = await createImageBitmap(file);
  const maxDim = 1600;
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close?.();
    throw new Error('No se pudo procesar la imagen');
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL('image/webp', 0.85);
}

function ChatSticker({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  const { ids, loaded } = useStickerFavorites();
  const id = /^\/api\/stickers\/([^/]+)\/image$/.exec(url)?.[1] ?? null;
  useEffect(() => {
    if (!loaded) void refreshStickerFavorites();
  }, [loaded]);
  if (broken) return <div className="chat-image-expired">Sticker no disponible</div>;
  const fav = id !== null && ids.includes(id);
  return (
    <div className="chat-sticker-wrap">
      <img src={url} alt="Sticker" className="chat-sticker" loading="lazy" onError={() => setBroken(true)} />
      {id && (
        <button
          type="button"
          className={`chat-sticker-fav ${fav ? 'on' : ''}`}
          aria-label={fav ? 'Quitar de mis favoritos' : 'Añadir a mis favoritos'}
          aria-pressed={fav}
          title={fav ? 'Quitar de mis favoritos' : 'Añadir a mis favoritos'}
          onClick={() => void setStickerFavorite(id, !fav).catch(() => undefined)}
        >
          <Star size={13} fill={fav ? 'currentColor' : 'none'} />
        </button>
      )}
    </div>
  );
}

function ChatImageAttachment({ url }: { url: string }) {
  const [expired, setExpired] = useState(false);
  const [open, setOpen] = useState(false);

  if (expired) {
    return <div className="chat-image-expired">Imagen no disponible</div>;
  }

  return (
    <>
      <button
        type="button"
        className="chat-image-wrap"
        aria-label="Ver imagen ampliada"
        onClick={() => setOpen(true)}
      >
        <img
          src={url}
          alt="Imagen adjunta"
          className="chat-image"
          loading="lazy"
          onError={() => setExpired(true)}
        />
      </button>
      {open && <ImageLightbox src={url} alt="Imagen adjunta" onClose={() => setOpen(false)} />}
    </>
  );
}

export function TextChat({
  channel,
  messages,
  onlineUsers,
  wsConnected,
  currentUser = null,
  onSendMessage,
  currentUserId,
  isAdmin = false,
  onDeleteMessage,
}: TextChatProps) {
  const [showStickers, setShowStickers] = useState(false);
  const [draft, setDraft] = useState('');
  const [staged, setStaged] = useState<StagedItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatMessage | null>(null);
  const dragDepth = useRef(0);
  const chatScale = useChatScale();
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [showMembers, setShowMembers] = useState(true);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [messages.length, channel?.id]);

  if (!channel) {
    return (
      <div className="stage-empty">
        <p>Selecciona o crea un canal de texto para empezar a chatear.</p>
      </div>
    );
  }

  const stageFile = async (file: File) => {
    setUploadError(null);
    const key = (stagedKey += 1);
    if (!IMAGE_TYPE.test(file.type)) {
      setStaged((prev) => [...prev, { key, file }]);
      return;
    }
    try {
      const preview = await prepareChatImage(file);
      setStaged((prev) => [...prev, { key, file, preview }]);
    } catch {
      setUploadError('No se pudo leer esa imagen.');
    }
  };

  const stageFiles = (files: Iterable<File>) => {
    for (const file of files) void stageFile(file);
  };

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    stageFiles(files);
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void stageFile(file);
          return;
        }
      }
    }
  };

  const canAttach = wsConnected && !uploading;
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

  const handleDragEnter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const handleDragOver = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = canAttach ? 'copy' : 'none';
  };
  const handleDragLeave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const handleDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (canAttach) stageFiles(Array.from(e.dataTransfer.files));
  };

  const handleWheel = (e: WheelEvent) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    chatScale.step(e.deltaY < 0 ? 1 : -1);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed && staged.length === 0) return;

    if (staged.length === 0) {
      onSendMessage(channel.id, trimmed);
      setDraft('');
      return;
    }

    // One message per file; the typed text goes with the first one.
    setUploading(true);
    setUploadError(null);
    let text = trimmed;
    try {
      for (const item of staged) {
        const { url } = item.preview
          ? await api.uploadChatImage(item.preview, channel.id)
          : await api.uploadChatFile(item.file, { channelId: channel.id });
        onSendMessage(channel.id, text, url);
        text = '';
        setStaged((prev) => prev.filter((p) => p.key !== item.key));
      }
      setDraft('');
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Error al subir el archivo');
    } finally {
      setUploading(false);
    }
  };

  const canDelete = (msg: ChatMessage) =>
    !!onDeleteMessage && (isAdmin || (currentUserId !== undefined && msg.userId === currentUserId));

  return (
    <div
      className="chat-layout"
      style={{ '--chat-scale': chatScale.scale.value } as CSSProperties}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="chat-main">
        {dragging && (
          <div className="chat-drop-zone" aria-live="polite">
            <Upload size={40} />
            <strong>{canAttach ? 'Suelta para adjuntar' : 'No se puede adjuntar ahora'}</strong>
            <span>Imágenes, vídeos y archivos (puedes soltar varios)</span>
          </div>
        )}
        <header className="stage-header">
          <div className="stage-title">
            <Hash size={20} className="muted-icon" />
            <h2>{channel.name}</h2>
          </div>
          <div className="chat-size-control" role="group" aria-label="Tamaño del chat">
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="Reducir tamaño del chat"
              title="Reducir tamaño (Ctrl + rueda)"
              disabled={!chatScale.canShrink}
              onClick={() => chatScale.step(-1)}
            >
              <Minus size={14} />
            </button>
            <span className="chat-size-label" aria-live="polite">{chatScale.scale.label}</span>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="Aumentar tamaño del chat"
              title="Aumentar tamaño (Ctrl + rueda)"
              disabled={!chatScale.canGrow}
              onClick={() => chatScale.step(1)}
            >
              <Plus size={14} />
            </button>
          </div>
          <button
            type="button"
            className={`btn-ghost btn-sm ${showMembers ? 'active' : ''}`}
            onClick={() => setShowMembers((v) => !v)}
            title="Mostrar/ocultar conectados"
          >
            <Users size={16} />
            <span>{onlineUsers.length}</span>
          </button>
        </header>

        <div className="message-feed" role="log" aria-label={`Mensajes de #${channel.name}`} onWheel={handleWheel}>
          {messages.length === 0 ? (
            <div className="chat-welcome">
              <div className="chat-welcome-icon">
                <Hash size={28} />
              </div>
              <h3>Bienvenido a #{channel.name}</h3>
              <p>Este es el comienzo del historial persistente de este canal.</p>
            </div>
          ) : (
            messages.map((msg) => (
              <div key={msg.id} className="message-row">
                <ClickableAvatar src={msg.avatarUrl} name={msg.username} />
                <div className="message-body">
                  <div className="message-meta">
                    <span className="message-author">{msg.username}</span>
                    <span className="message-time">{formatMessageTime(msg.createdAt)}</span>
                    {canDelete(msg) && (
                      <button
                        type="button"
                        className="icon-btn-sm message-delete"
                        aria-label="Borrar mensaje"
                        title="Borrar mensaje"
                        onClick={() => setPendingDelete(msg)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                  {msg.content && <div className="message-content">{msg.content}</div>}
                  {msg.attachmentUrl &&
                    (msg.attachmentUrl.startsWith('/api/stickers/') ? (
                      <ChatSticker url={msg.attachmentUrl} />
                    ) : msg.attachmentUrl.startsWith('/api/files/') ? (
                      <ChatFileCard url={msg.attachmentUrl} />
                    ) : (
                      <ChatImageAttachment url={msg.attachmentUrl} />
                    ))}
                </div>
              </div>
            ))
          )}
          <div ref={bottomRef} />
        </div>

        {uploadError && (
          <div className="alert-banner" role="alert">
            {uploadError}
          </div>
        )}

        {staged.map((item) => (
          <div className="chat-attachment-preview" key={item.key}>
            {item.preview ? (
              <img src={item.preview} alt="Vista previa" />
            ) : (
              <span className="chat-file-icon" aria-hidden="true">
                <FileTypeIcon name={item.file.name} />
              </span>
            )}
            <div className="chat-attachment-info">
              <span>{item.preview ? 'Imagen lista para enviar' : item.file.name}</span>
              {!item.preview && <small>{formatBytes(item.file.size)}</small>}
            </div>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => setStaged((prev) => prev.filter((p) => p.key !== item.key))}
              aria-label={item.preview ? 'Quitar imagen' : 'Quitar archivo'}
              disabled={uploading}
            >
              <X size={14} />
            </button>
          </div>
        ))}

        <form className="chat-composer" onSubmit={(e) => void handleSubmit(e)}>
          <input
            ref={fileInputRef}
            type="file"
            onChange={handleFileSelect}
            multiple
            hidden
          />
          <button
            type="button"
            className={`icon-btn ${showStickers ? 'active' : ''}`}
            aria-label="Stickers"
            title="Stickers"
            disabled={!wsConnected || uploading}
            onClick={() => setShowStickers((v) => !v)}
          >
            <Smile size={18} />
          </button>
          {showStickers && (
            <StickerPicker
              user={currentUser}
              onClose={() => setShowStickers(false)}
              onPick={(sticker) => {
                onSendMessage(channel.id, '', stickerImageUrl(sticker.id));
                setShowStickers(false);
              }}
            />
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Adjuntar archivo"
            title="Adjuntar archivo o imagen"
            disabled={!wsConnected || uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={18} />
          </button>
          <input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={handlePaste}
            placeholder={
              wsConnected
                ? `Enviar mensaje a #${channel.name} (pega o arrastra archivos)`
                : 'Reconectando chat en tiempo real...'
            }
            disabled={!wsConnected || uploading}
          />
          <button
            type="submit"
            className="btn-primary"
            aria-label="Enviar mensaje"
            disabled={!wsConnected || uploading || (!draft.trim() && staged.length === 0)}
          >
            <Send size={16} />
          </button>
        </form>
      </div>

      {pendingDelete && (
        <div className="confirm-overlay" role="presentation" onClick={() => setPendingDelete(null)}>
          <div
            className="confirm-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-delete-title"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.key === 'Escape' && setPendingDelete(null)}
          >
            <h3 id="confirm-delete-title">¿Borrar este mensaje?</h3>
            <p>
              {pendingDelete.attachmentUrl
                ? 'Se borrará para todos y también el archivo adjunto del servidor. No se puede deshacer.'
                : 'Se borrará para todos. No se puede deshacer.'}
            </p>
            <div className="confirm-actions">
              <button type="button" className="btn-ghost" autoFocus onClick={() => setPendingDelete(null)}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn-danger"
                onClick={() => {
                  onDeleteMessage?.(pendingDelete.id);
                  setPendingDelete(null);
                }}
              >
                Borrar
              </button>
            </div>
          </div>
        </div>
      )}

      {showMembers && (
        <aside className="members-drawer" aria-label="Usuarios conectados">
          <div className="section-label">Conectados — {onlineUsers.length}</div>
          <div className="members-list">
            {onlineUsers.map((member) => (
              <div key={`${member.userId}-${member.username}`} className="member-item">
                <ClickableAvatar src={member.avatarUrl} name={member.username} />
                <span className="member-name">{member.username}</span>
                {member.role === 'admin' && <span className="role-tag">ADMIN</span>}
              </div>
            ))}
          </div>
        </aside>
      )}
    </div>
  );
}
