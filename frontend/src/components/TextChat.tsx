import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type FormEvent, type WheelEvent, type CSSProperties } from 'react';
import { Hash, MoreHorizontal, Minus, Paperclip, Pin, Plus, Send, Smile, Star, Upload, Users, X } from 'lucide-react';
import { api, stickerImageUrl } from '../api/client.js';
import { useChatScale } from '../utils/chatScale.js';
import { feedback } from '../utils/feedback.js';
import { refreshStickerFavorites, setStickerFavorite, useStickerFavorites } from '../utils/stickerFavorites.js';
import { StickerPicker } from './StickerPicker.js';
import { MENU_ICONS, MessageMenu, type MenuAction } from './MessageMenu.js';
import { ReactionChips, ReplyQuote } from './ChatMessageExtras.js';
import { ImageLightbox } from './ImageLightbox.js';
import { ChatFileCard, FileTypeIcon, formatBytes } from './ChatFileCard.js';
import { Avatar } from './Avatar.js';
import type { Channel, ChatMessage, PresenceUser, User } from '../types/discord.js';
import {
  EMPTY_DRAFT,
  getChatDraft,
  newClientId,
  setChatDraft,
  textAfterSend,
  type ChatDraft,
} from '../state/chatDrafts.js';

interface TextChatProps {
  channel: Channel | null;
  messages: ChatMessage[];
  onlineUsers: PresenceUser[];
  wsConnected: boolean;
  currentUser?: User | null;
  /**
   * Sends a message; the returned promise settles when the server confirms (or rejects) it.
   * `clientId` makes retries idempotent: the server never stores the same one twice.
   */
  onSendMessage: (
    channelId: number,
    content: string,
    attachmentUrl?: string,
    replyTo?: number,
    clientId?: string,
  ) => void | Promise<unknown>;
  /** Id of the signed-in user: enables deleting their own messages. */
  currentUserId?: number;
  /** Admins can delete any message. */
  isAdmin?: boolean;
  onDeleteMessage?: (messageId: number) => void;
  onEditMessage?: (messageId: number, content: string) => void;
  onReact?: (messageId: number, reaction: { emoji?: string; stickerId?: string }) => void;
  onPinMessage?: (messageId: number, pinned: boolean) => void;
  /** Pinned messages of the channel. */
  pins?: ChatMessage[];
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
  onEditMessage,
  onReact,
  onPinMessage,
  pins = [],
}: TextChatProps) {
  const [showStickers, setShowStickers] = useState(false);
  // Composer contents (text, staged files, reply) belong to the channel on screen; the other
  // channels' drafts wait in chatDrafts until the user comes back to them.
  const [composer, setComposer] = useState<ChatDraft>(() => (channel ? getChatDraft(channel.id) : EMPTY_DRAFT));
  const { text: draft, staged, replyTo } = composer;
  const composerRef = useRef(composer);
  composerRef.current = composer;
  /** Channel whose draft `composer` holds (null once unmounted: updates then go to the store). */
  const shownChannelRef = useRef<number | null>(channel?.id ?? null);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatMessage | null>(null);
  const [menu, setMenu] = useState<{ msg: ChatMessage; x: number; y: number } | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [showPins, setShowPins] = useState(false);
  const longPress = useRef<number | undefined>(undefined);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const draftRef = useRef<HTMLInputElement | null>(null);
  const editRef = useRef<HTMLInputElement | null>(null);
  const wasUploading = useRef(false);

  /** Focuses an input with the caret at the end, after the closing menu has released focus. */
  const focusLater = (target: { current: HTMLInputElement | null }) => {
    window.setTimeout(() => {
      const el = target.current;
      if (!el || el.disabled) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange?.(end, end);
    }, 0);
  };

  const dragDepth = useRef(0);
  const chatScale = useChatScale();
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [showMembers, setShowMembers] = useState(true);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Focus the in-place editor (caret at the end) once it is mounted.
  const editingId = editing?.id;
  useEffect(() => {
    if (editingId !== undefined) focusLater(editRef);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId]);

  // Back to the text box when an upload/send finishes (the box is disabled while uploading).
  useEffect(() => {
    if (wasUploading.current && !uploading) focusLater(draftRef);
    wasUploading.current = uploading;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploading]);

  /** Applies a change to a channel's draft, whether it is on screen or stored. */
  const updateDraft = (channelId: number, fn: (d: ChatDraft) => ChatDraft) => {
    if (shownChannelRef.current === channelId) setComposer(fn);
    else setChatDraft(channelId, fn(getChatDraft(channelId)));
  };
  const setDraft = (text: string) => setComposer((c) => ({ ...c, text, textClientId: undefined }));
  const setReplyTo = (msg: ChatMessage | null) => setComposer((c) => ({ ...c, replyTo: msg }));

  // Switching channel: park this channel's draft and bring back the other one's. Layout effect,
  // so a send finishing in between already sees the new channel in shownChannelRef.
  const channelId = channel?.id ?? null;
  useLayoutEffect(() => {
    const prev = shownChannelRef.current;
    if (prev === channelId) return;
    if (prev !== null) setChatDraft(prev, composerRef.current);
    shownChannelRef.current = channelId;
    setComposer(channelId !== null ? getChatDraft(channelId) : EMPTY_DRAFT);
    setEditing(null);
    setMenu(null);
    setShowPins(false);
    setUploadError(null);
  }, [channelId]);

  useLayoutEffect(
    () => () => {
      if (shownChannelRef.current !== null) setChatDraft(shownChannelRef.current, composerRef.current);
      shownChannelRef.current = null;
    },
    [],
  );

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
    const target = channel.id;
    const add = (item: ChatDraft['staged'][number]) =>
      updateDraft(target, (d) => ({ ...d, staged: [...d.staged, item] }));
    if (!IMAGE_TYPE.test(file.type)) {
      add({ key, file, clientId: newClientId() });
      return;
    }
    try {
      const preview = await prepareChatImage(file);
      add({ key, file, preview, clientId: newClientId() });
    } catch {
      setUploadError('No se pudo leer esa imagen.');
      feedback('error');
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

  const sendFailed = (err: unknown) => {
    setUploadError(
      err instanceof Error && err.message
        ? err.message
        : 'No se pudo enviar el mensaje. Sigue en el cuadro: pulsa enviar para reintentar.',
    );
    feedback('error');
  };

  // Everything stays in the draft until the server confirms it; a retry reuses the same
  // clientId (and the already uploaded file), so it never produces a second message.
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || uploading) return;
    const target = channel.id;
    const trimmed = draft.trim();
    const items = staged;
    if (!trimmed && items.length === 0) return;

    const replyId = replyTo?.id;
    const clearReply = (d: ChatDraft) => (replyId && d.replyTo?.id === replyId ? null : d.replyTo);
    setUploadError(null);
    if (items.length === 0) {
      const clientId = composer.textClientId ?? newClientId();
      updateDraft(target, (d) => ({ ...d, textClientId: clientId }));
      setSending(true);
      try {
        await onSendMessage(target, trimmed, undefined, replyId, clientId);
        updateDraft(target, (d) => ({
          ...d,
          text: textAfterSend(d.text, trimmed),
          textClientId: undefined,
          replyTo: clearReply(d),
        }));
        focusLater(draftRef);
      } catch (err) {
        sendFailed(err);
      } finally {
        setSending(false);
      }
      return;
    }

    // One message per file; the typed text goes with the first one.
    setUploading(true);
    let text = trimmed;
    try {
      for (const item of items) {
        let url = item.uploadedUrl;
        if (!url) {
          const uploaded = item.preview
            ? await api.uploadChatImage(item.preview, target)
            : await api.uploadChatFile(item.file, { channelId: target });
          url = uploaded.url;
          updateDraft(target, (d) => ({
            ...d,
            staged: d.staged.map((p) => (p.key === item.key ? { ...p, uploadedUrl: uploaded.url } : p)),
          }));
        }
        const first = item === items[0];
        await onSendMessage(target, text, url, first ? replyId : undefined, item.clientId);
        const sentText = text;
        updateDraft(target, (d) => ({
          ...d,
          staged: d.staged.filter((p) => p.key !== item.key),
          ...(sentText ? { text: textAfterSend(d.text, sentText), textClientId: undefined } : {}),
          replyTo: first ? clearReply(d) : d.replyTo,
        }));
        text = '';
      }
      feedback('uploadDone');
    } catch (err) {
      sendFailed(err);
    } finally {
      setUploading(false);
    }
  };

  const jumpTo = (id: number) => {
    const el = feedRef.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (!el) {
      setUploadError('Ese mensaje está más arriba en el historial y no está cargado.');
      return;
    }
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    el.classList.add('message-flash');
    window.setTimeout(() => el.classList.remove('message-flash'), 1600);
  };

  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';

  const openMenu = (msg: ChatMessage, x: number, y: number) => setMenu({ msg, x, y });
  const closeMenu = () => setMenu(null);

  const menuActions = (msg: ChatMessage): MenuAction[] => {
    const actions: MenuAction[] = [];
    const isAuthor = currentUserId !== undefined && msg.userId === currentUserId;
    const run = (fn: () => void) => () => {
      closeMenu();
      fn();
    };
    actions.push({ id: 'reply', label: 'Responder', icon: MENU_ICONS.reply, onSelect: run(() => {
        setReplyTo(msg);
        focusLater(draftRef);
      }),
    });
    if (isAuthor && onEditMessage && msg.content && !msg.attachmentUrl) {
      actions.push({
        id: 'edit',
        label: 'Editar mensaje',
        icon: MENU_ICONS.edit,
        onSelect: run(() => setEditing({ id: msg.id, text: msg.content })),
      });
    }
    if (msg.content && canCopy) {
      actions.push({
        id: 'copy',
        label: 'Copiar texto',
        icon: MENU_ICONS.copy,
        onSelect: run(() => {
          navigator.clipboard.writeText(msg.content).then(
            () => feedback('copy'),
            () => {
              setUploadError('No se pudo copiar el texto.');
              feedback('error');
            },
          );
        }),
      });
    }
    if ((isAuthor || isAdmin) && onPinMessage) {
      actions.push({
        id: 'pin',
        label: msg.pinnedAt ? 'Desfijar mensaje' : 'Fijar mensaje',
        icon: msg.pinnedAt ? MENU_ICONS.unpin : MENU_ICONS.pin,
        onSelect: run(() => onPinMessage(msg.id, !msg.pinnedAt)),
      });
    }
    if (canDelete(msg)) {
      actions.push({
        id: 'delete',
        label: 'Eliminar mensaje',
        icon: MENU_ICONS.delete,
        danger: true,
        onSelect: run(() => setPendingDelete(msg)),
      });
    }
    return actions;
  };

  const saveEdit = () => {
    if (!editing) return;
    const text = editing.text.trim();
    const original = messages.find((m) => m.id === editing.id);
    if (text && original && text !== original.content) onEditMessage?.(editing.id, text);
    setEditing(null);
    focusLater(draftRef);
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
            className={`btn-ghost btn-sm ${showPins ? 'active' : ''}`}
            onClick={() => setShowPins((v) => !v)}
            aria-label="Mensajes fijados"
            aria-expanded={showPins}
            title="Mensajes fijados"
          >
            <Pin size={16} />
            <span>{pins.length}</span>
          </button>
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

        {showPins && (
          <div className="pins-panel" role="region" aria-label="Mensajes fijados del canal">
            <div className="pins-panel-head">
              <strong>Mensajes fijados</strong>
              <button type="button" className="icon-btn-sm" aria-label="Cerrar mensajes fijados" onClick={() => setShowPins(false)}>
                <X size={14} />
              </button>
            </div>
            {pins.length === 0 ? (
              <p className="pins-empty">Aún no hay mensajes fijados en este canal.</p>
            ) : (
              pins.map((pin) => (
                <button
                  key={pin.id}
                  type="button"
                  className="pin-item"
                  onClick={() => {
                    jumpTo(pin.id);
                    setShowPins(false);
                  }}
                >
                  <strong>{pin.username}</strong>
                  <span>{pin.content || (pin.attachmentUrl ? 'Archivo adjunto' : '')}</span>
                </button>
              ))
            )}
          </div>
        )}

        <div className="message-feed" role="log" aria-label={`Mensajes de #${channel.name}`} onWheel={handleWheel} ref={feedRef}>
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
              <div
                key={msg.id}
                className={`message-row${msg.pinnedAt ? ' pinned' : ''}${menu?.msg.id === msg.id ? ' menu-open' : ''}`}
                data-message-id={msg.id}
                onContextMenu={(e) => {
                  if (editing?.id === msg.id) return;
                  e.preventDefault();
                  openMenu(msg, e.clientX, e.clientY);
                }}
                onTouchStart={(e) => {
                  const t = e.touches[0];
                  if (!t || editing?.id === msg.id) return;
                  window.clearTimeout(longPress.current);
                  longPress.current = window.setTimeout(() => openMenu(msg, t.clientX, t.clientY), 500);
                }}
                onTouchMove={() => window.clearTimeout(longPress.current)}
                onTouchEnd={() => window.clearTimeout(longPress.current)}
                onTouchCancel={() => window.clearTimeout(longPress.current)}
              >
                <ClickableAvatar src={msg.avatarUrl} name={msg.username} />
                <div className="message-body">
                  <div className="message-meta">
                    <span className="message-author">{msg.username}</span>
                    <span className="message-time">{formatMessageTime(msg.createdAt)}</span>
                    {msg.editedAt ? <span className="message-edited">(editado)</span> : null}
                    {msg.pinnedAt ? (
                      <span className="message-pin-mark" title="Mensaje fijado">
                        <Pin size={12} />
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="icon-btn-sm message-more"
                      aria-label="Más acciones"
                      aria-haspopup="menu"
                      title="Más acciones"
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        openMenu(msg, r.left, r.bottom + 4);
                      }}
                    >
                      <MoreHorizontal size={14} />
                    </button>
                  </div>
                  <ReplyQuote message={msg} onJump={jumpTo} />
                  {editing?.id === msg.id ? (
                    <input
                      className="message-edit-input"
                      aria-label="Editar mensaje"
                      ref={editRef}
                      value={editing.text}
                      maxLength={2000}
                      onChange={(e) => setEditing({ id: msg.id, text: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          saveEdit();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditing(null);
                          focusLater(draftRef);
                        }
                      }}
                    />
                  ) : (
                    msg.content && <div className="message-content">{msg.content}</div>
                  )}
                  {msg.attachmentUrl &&
                    (msg.attachmentUrl.startsWith('/api/stickers/') ? (
                      <ChatSticker url={msg.attachmentUrl} />
                    ) : msg.attachmentUrl.startsWith('/api/files/') ? (
                      <ChatFileCard url={msg.attachmentUrl} />
                    ) : (
                      <ChatImageAttachment url={msg.attachmentUrl} />
                    ))}
                  <ReactionChips
                    reactions={msg.reactions ?? []}
                    currentUserId={currentUserId}
                    onToggle={(r) => onReact?.(msg.id, r.stickerId ? { stickerId: r.stickerId } : { emoji: r.emoji ?? r.key })}
                  />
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

        {replyTo && (
          <div className="reply-bar">
            <span>
              Respondiendo a <strong>{replyTo.username}</strong>
              <em>{replyTo.content ? ` ${replyTo.content.slice(0, 80)}` : ' (archivo adjunto)'}</em>
            </span>
            <button type="button" className="icon-btn-sm" aria-label="Cancelar respuesta" onClick={() => {
                setReplyTo(null);
                focusLater(draftRef);
              }}
            >
              <X size={14} />
            </button>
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
              onClick={() => updateDraft(channel.id, (d) => ({ ...d, staged: d.staged.filter((p) => p.key !== item.key) }))}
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
                Promise.resolve(
                  onSendMessage(channel.id, '', stickerImageUrl(sticker.id), undefined, newClientId()),
                ).catch(sendFailed);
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
            ref={draftRef}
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
            disabled={!wsConnected || uploading || sending || (!draft.trim() && staged.length === 0)}
          >
            <Send size={16} />
          </button>
        </form>
      </div>

      {menu && (
        <MessageMenu
          x={menu.x}
          y={menu.y}
          actions={menuActions(menu.msg)}
          user={currentUser}
          onReactEmoji={(emoji) => {
            onReact?.(menu.msg.id, { emoji });
            closeMenu();
          }}
          onReactSticker={(sticker) => {
            onReact?.(menu.msg.id, { stickerId: sticker.id });
            closeMenu();
          }}
          onClose={closeMenu}
        />
      )}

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
