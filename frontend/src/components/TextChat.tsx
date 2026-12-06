import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent } from 'react';
import { Hash, Paperclip, Send, Smile, Users, X } from 'lucide-react';
import { api, stickerImageUrl } from '../api/client.js';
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
  if (broken) return <div className="chat-image-expired">Sticker no disponible</div>;
  return <img src={url} alt="Sticker" className="chat-sticker" loading="lazy" onError={() => setBroken(true)} />;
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
}: TextChatProps) {
  const [showStickers, setShowStickers] = useState(false);
  const [draft, setDraft] = useState('');
  const [stagedImage, setStagedImage] = useState<string | null>(null);
  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [folder, setFolder] = useState('');
  const [folders, setFolders] = useState<string[]>([]);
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
    if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) {
      setStagedImage(null);
      setStagedFile(file);
      void api.listFileFolders().then(setFolders).catch(() => setFolders([]));
      return;
    }
    setStagedFile(null);
    try {
      const dataUrl = await prepareChatImage(file);
      setStagedImage(dataUrl);
    } catch {
      setUploadError('No se pudo leer esa imagen.');
    }
  };

  const handleFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void stageFile(file);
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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed && !stagedImage && !stagedFile) return;

    if (stagedFile) {
      setUploading(true);
      setUploadError(null);
      try {
        const { url } = await api.uploadChatFile(stagedFile, { folder, channelId: channel.id });
        onSendMessage(channel.id, trimmed, url);
        setDraft('');
        setStagedFile(null);
        setFolder('');
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : 'Error al subir el archivo');
      } finally {
        setUploading(false);
      }
      return;
    }

    if (stagedImage) {
      setUploading(true);
      setUploadError(null);
      try {
        const { url } = await api.uploadChatImage(stagedImage, channel.id);
        onSendMessage(channel.id, trimmed, url);
        setDraft('');
        setStagedImage(null);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : 'Error al subir la imagen');
      } finally {
        setUploading(false);
      }
      return;
    }

    onSendMessage(channel.id, trimmed);
    setDraft('');
  };

  return (
    <div className="chat-layout">
      <div className="chat-main">
        <header className="stage-header">
          <div className="stage-title">
            <Hash size={20} className="muted-icon" />
            <h2>{channel.name}</h2>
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

        <div className="message-feed" role="log" aria-label={`Mensajes de #${channel.name}`}>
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
                <Avatar src={msg.avatarUrl} name={msg.username} className="small" />
                <div className="message-body">
                  <div className="message-meta">
                    <span className="message-author">{msg.username}</span>
                    <span className="message-time">{formatMessageTime(msg.createdAt)}</span>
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

        {stagedImage && (
          <div className="chat-attachment-preview">
            <img src={stagedImage} alt="Vista previa" />
            <div className="chat-attachment-info">
              <span>Imagen lista para enviar</span>
              <small>Se guarda de forma permanente</small>
            </div>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => setStagedImage(null)}
              aria-label="Quitar imagen"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {stagedFile && (
          <div className="chat-attachment-preview">
            <span className="chat-file-icon" aria-hidden="true">
              <FileTypeIcon name={stagedFile.name} />
            </span>
            <div className="chat-attachment-info">
              <span>{stagedFile.name}</span>
              <small>{formatBytes(stagedFile.size)} · se guarda de forma permanente</small>
              <input
                type="text"
                className="chat-folder-input"
                list="chat-folder-options"
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                placeholder={`Carpeta (vacío = #${channel.name})`}
                aria-label="Carpeta de destino"
                maxLength={200}
                disabled={uploading}
              />
              <datalist id="chat-folder-options">
                {folders.map((f) => (
                  <option key={f} value={f} />
                ))}
              </datalist>
            </div>
            <button
              type="button"
              className="icon-btn-sm"
              onClick={() => setStagedFile(null)}
              aria-label="Quitar archivo"
            >
              <X size={14} />
            </button>
          </div>
        )}

        <form className="chat-composer" onSubmit={(e) => void handleSubmit(e)}>
          <input
            ref={fileInputRef}
            type="file"
            onChange={handleFileSelect}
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
                ? `Enviar mensaje a #${channel.name} (o pega una imagen)`
                : 'Reconectando chat en tiempo real...'
            }
            disabled={!wsConnected || uploading}
          />
          <button
            type="submit"
            className="btn-primary"
            aria-label="Enviar mensaje"
            disabled={!wsConnected || uploading || (!draft.trim() && !stagedImage && !stagedFile)}
          >
            <Send size={16} />
          </button>
        </form>
      </div>

      {showMembers && (
        <aside className="members-drawer" aria-label="Usuarios conectados">
          <div className="section-label">Conectados — {onlineUsers.length}</div>
          <div className="members-list">
            {onlineUsers.map((member) => (
              <div key={`${member.userId}-${member.username}`} className="member-item">
                <Avatar src={member.avatarUrl} name={member.username} className="small" />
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
