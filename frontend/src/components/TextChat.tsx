import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type WheelEvent,
  type CSSProperties,
  type MutableRefObject,
} from 'react';
import { useAppWindowVisible } from '../utils/windowVisibility.js';
import { useExternalStore, type ReadableStore } from '../state/externalStore.js';
import { ArrowDown, Copy, Download, Hash, Maximize2, MoreHorizontal, Minus, Paperclip, Pin, Plus, Send, Smile, Star, Upload, Users, Volume2, VolumeX, X } from 'lucide-react';
import { api, stickerImageUrl } from '../api/client.js';
import { useChatScale } from '../utils/chatScale.js';
import { feedback } from '../utils/feedback.js';
import { refreshStickerFavorites, setStickerFavorite, useStickerFavorites } from '../utils/stickerFavorites.js';
import { StickerPicker } from './StickerPicker.js';
import {
  liveStickerMessages,
  playChatStickerSound,
  STICKER_REPLAY_TIMES,
  stickerIdFromUrl,
  useChatStickerPlaying,
  useChatStickerStarts,
  useStickerHasSound,
  type FeedTail,
} from '../utils/chatStickerSound.js';
import { stickerHasSound } from '../utils/stickerSound.js';
import { loadStickerBlob, useRestartableStickerSrc } from '../utils/stickerAnimation.js';
import { MENU_ICONS, MessageMenu, type MenuAction } from './MessageMenu.js';
import { ReactionChips, ReplyQuote } from './ChatMessageExtras.js';
import { ImageLightbox } from './ImageLightbox.js';
import { ChatFileCard, FileTypeIcon, formatBytes } from './ChatFileCard.js';
import { ClickableAvatar } from './ClickableAvatar.js';
import { toggleMembersPanel, useMembersPanelOpen } from '../utils/membersPanel.js';
import { mentionsEveryone, mentionsUser, renderChatText } from '../utils/chatMarkdown.js';
import { useMentionWords } from '../utils/mentionWords.js';
import type { Channel, ChatMessage, PresenceUser, TypingUser, User } from '../types/discord.js';
import {
  EMPTY_DRAFT,
  getChatDraft,
  newClientId,
  setChatDraft,
  textAfterSend,
  getChatLeftAtBottom,
  setChatLeftAtBottom,
  getChatScrollSpot,
  setChatScrollSpot,
  type ChatDraft,
} from '../state/chatDrafts.js';
import { canWriteImageToClipboard, copyImageToClipboard, pastedFile } from '../utils/clipboardMedia.js';
import { useNarrowScreen } from '../utils/useNarrowScreen.js';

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
  /** Last message this user had read in the channel (opens there, under "Nuevos mensajes"). */
  lastReadId?: number | null;
  /** True while the read markers are still loading: the first positioning waits for them. */
  waitForReadState?: boolean;
  /** Called (debounced) with the newest message once the user has seen the bottom of the feed. */
  onMarkRead?: (messageId: number) => void;
  /** False until the channel's latest page has arrived (defaults to true). */
  historyLoaded?: boolean;
  /** There are older messages on the server than the oldest one shown. */
  hasMoreHistory?: boolean;
  /** Loads the previous page of history; resolves with it (empty when there is no more). */
  onLoadOlder?: (before?: number) => Promise<ChatMessage[]>;
  /** Allows the store to release old pages once the reader is following the live tail. */
  onHistoryFollowingLatest?: (channelId: number, following: boolean) => void;
  /** People writing in this channel right now. */
  typingUsers?: TypingUser[];
  /**
   * Live «escribiendo…» per channel (takes the place of `typingUsers`): only the typing line
   * subscribes to it, so a typing ping does not repaint the whole chat.
   */
  typingStore?: ReadableStore<Record<number, TypingUser[]>>;
  /** Called (throttled) while the user types in the composer. */
  onTyping?: () => void;
  /** False while the listener is deafened: sticker sounds stay silent (default true). */
  soundsEnabled?: boolean;
}

/** Distance from the bottom (px) still counted as "at the bottom". */
const NEAR_BOTTOM_PX = 80;
/** Start loading older history when the user scrolls this close to the top (px). */
const LOAD_OLDER_PX = 300;
/** Consecutive messages of one author within this window share one header. */
const GROUP_WINDOW_MS = 7 * 60_000;
/** Pages loaded at most to reach the last read message when opening a channel. */
const MAX_ENTRY_PAGES = 4;
/** Pages loaded at most to reach a quoted/pinned message that is not loaded. */
const MAX_JUMP_PAGES = 20;
const MARK_READ_DELAY_MS = 800;
const TYPING_PING_MS = 3000;
const MAX_COMPOSER_PX = 200;
/** After restoring a reading position, content loading above it (images) does not move it for this long. */
const RESTORE_HOLD_MS = 2000;
/** …and for up to this long while attachments in the feed have not got their size yet. */
const RESTORE_HOLD_MAX_MS = 15_000;

const IMAGE_TYPE = /^image\/(png|jpe?g|webp|gif)$/;
let stagedKey = 0;

function toDate(value: number | string): Date | null {
  const normalized = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatMessageTime(value: number | string): string {
  const date = toDate(value);
  return date ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
}

function formatFullDate(value: number | string): string {
  const date = toDate(value);
  return date
    ? date.toLocaleString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** "Hoy", "Ayer" or the long date, for the separators between days. */
function dayLabel(d: Date, now = new Date()): string {
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(now)) return 'Hoy';
  if (dayKey(d) === dayKey(yesterday)) return 'Ayer';
  return d.toLocaleDateString([], {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

function typingText(users: TypingUser[]): string {
  const names = users.map((u) => u.username);
  if (names.length === 0) return '';
  if (names.length === 1) return `${names[0]} está escribiendo…`;
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]} están escribiendo…`;
  return 'Varias personas están escribiendo…';
}

const NO_TYPING: TypingUser[] = [];
const NO_NAMES: ReadonlySet<string> = new Set();

function ChatTyping({ users }: { users: TypingUser[] }) {
  return (
    <div className="chat-typing" aria-live="polite">
      {users.length > 0 && (
        <>
          <span className="chat-typing-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>{typingText(users)}</span>
        </>
      )}
    </div>
  );
}

function LiveChatTyping({ store, channelId }: { store: ReadableStore<Record<number, TypingUser[]>>; channelId: number | null }) {
  const users = useExternalStore(store, (all) => (channelId === null ? NO_TYPING : all[channelId] ?? NO_TYPING));
  return <ChatTyping users={users} />;
}

/** "@ana" being typed right before the caret, if any. */
function mentionAtCaret(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([\p{L}\p{N}_.-]{0,32})$/u.exec(text.slice(0, caret));
  return m ? { start: caret - m[2]!.length - 1, query: m[2]! } : null;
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

function ChatSticker({ message, soundsEnabled }: { message: ChatMessage; soundsEnabled: boolean }) {
  const url = message.attachmentUrl ?? '';
  const [broken, setBroken] = useState(false);
  const { ids, loaded } = useStickerFavorites();
  const id = stickerIdFromUrl(url);
  const hasSound = useStickerHasSound(id);
  const sounding = useChatStickerPlaying(message.id);
  // Each time its sound starts, the animation starts again from frame 0, in step with it.
  const src = useRestartableStickerSrc(id, useChatStickerStarts(message.id)) ?? url;
  useEffect(() => {
    if (!loaded) void refreshStickerFavorites();
  }, [loaded]);
  useEffect(() => {
    // Have the bytes ready, so the restart does not lag behind the sound.
    if (id && hasSound) void loadStickerBlob(id);
  }, [id, hasSound]);
  if (broken) return <div className="chat-image-expired">Sticker no disponible</div>;
  const fav = id !== null && ids.includes(id);
  const soundLabel = !soundsEnabled
    ? 'Sonido del sticker (silenciado: tienes el audio desactivado)'
    : sounding
      ? 'Sonando'
      : 'Reproducir el sonido del sticker';
  return (
    <div className="chat-sticker-wrap">
      <img src={src} alt="Sticker" className="chat-sticker" loading="lazy" draggable={false} onError={() => setBroken(true)} />
      {hasSound && (
        <button
          type="button"
          className={`chat-sticker-sound${sounding ? ' on' : ''}`}
          aria-label={soundLabel}
          aria-pressed={sounding}
          title={soundLabel}
          disabled={!soundsEnabled || sounding}
          onClick={() => void playChatStickerSound(message, STICKER_REPLAY_TIMES)}
        >
          {sounding ? <Volume2 size={13} /> : <VolumeX size={13} />}
        </button>
      )}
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
          draggable={false}
          onError={() => setExpired(true)}
        />
      </button>
      {open && <ImageLightbox src={url} alt="Imagen adjunta" onClose={() => setOpen(false)} />}
    </>
  );
}

interface ChatRowActions {
  /** `image`: the picture right-clicked inside the message, for its own actions. */
  openMenu: (message: ChatMessage, x: number, y: number, image?: string) => void;
  jumpTo: (id: number) => Promise<void>;
  edit: (id: number, text: string) => void;
  saveEdit: () => void;
  cancelEdit: () => void;
  react: TextChatProps['onReact'];
}

interface ChatMessageRowProps {
  msg: ChatMessage;
  prev: ChatMessage | undefined;
  showDivider: boolean;
  menuOpen: boolean;
  editingText: string | null;
  currentUserId?: number;
  myName: string | null;
  mentionableSet: ReadonlySet<string>;
  /** Words that mention everyone («all», «todos»…), lower case. */
  everyoneWords: readonly string[];
  everyoneSet: ReadonlySet<string>;
  // Refresh relative day labels when the calendar day changes.
  today: string;
  actions: { current: ChatRowActions | null };
  editRef: MutableRefObject<HTMLTextAreaElement | null>;
  longPress: MutableRefObject<number | undefined>;
  soundsEnabled: boolean;
}

// The composer and other rows can update without parsing this message's text,
// recalculating dates or rendering its attachments and reactions again.
const ChatMessageRow = memo(function ChatMessageRow({
  msg, prev, showDivider, menuOpen, editingText, currentUserId, myName,
  mentionableSet, everyoneWords, everyoneSet, actions, editRef, longPress, soundsEnabled,
}: ChatMessageRowProps) {
  const date = toDate(msg.createdAt);
  const prevDate = prev ? toDate(prev.createdAt) : null;
  const newDay = !!date && (!prevDate || dayKey(date) !== dayKey(prevDate));
  const compact =
    !!prev &&
    !newDay &&
    !showDivider &&
    !msg.replyToId &&
    prev.userId === msg.userId &&
    !!date &&
    !!prevDate &&
    date.getTime() - prevDate.getTime() < GROUP_WINDOW_MS;
  const mentionsMe =
    msg.userId !== currentUserId && (mentionsUser(msg.content, myName) || mentionsEveryone(msg.content, everyoneWords));
  const moreButton = (
    <button
      type="button"
      className={`icon-btn-sm message-more${compact ? ' floating' : ''}`}
      aria-label="Más acciones"
      aria-haspopup="menu"
      title="Más acciones"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        actions.current?.openMenu(msg, r.left, r.bottom + 4);
      }}
    >
      <MoreHorizontal size={14} />
    </button>
  );
  return (
    <Fragment key={msg.id}>
      {newDay && date && (
        <div className="chat-day-divider" role="separator" aria-label={dayLabel(date)}>
          <span>{dayLabel(date)}</span>
        </div>
      )}
      {showDivider && (
        <div className="chat-new-divider" role="separator" aria-label="Nuevos mensajes">
          <span>Nuevos</span>
        </div>
      )}
      <div
        className={`message-row${compact ? ' compact' : ''}${msg.pinnedAt ? ' pinned' : ''}${
          mentionsMe ? ' mentions-me' : ''
        }${menuOpen ? ' menu-open' : ''}`}
        data-message-id={msg.id}
        onContextMenu={(e) => {
          if (editingText !== null) return;
          e.preventDefault();
          const picture = (e.target as Element).closest?.('img.chat-image');
          actions.current?.openMenu(msg, e.clientX, e.clientY, picture?.getAttribute('src') ?? undefined);
        }}
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (!t || editingText !== null) return;
          window.clearTimeout(longPress.current);
          longPress.current = window.setTimeout(() => actions.current?.openMenu(msg, t.clientX, t.clientY), 500);
        }}
        onTouchMove={() => window.clearTimeout(longPress.current)}
        onTouchEnd={() => window.clearTimeout(longPress.current)}
        onTouchCancel={() => window.clearTimeout(longPress.current)}
      >
        {compact ? (
          <span className="message-gutter">
            <time className="message-time" dateTime={date?.toISOString()} title={formatFullDate(msg.createdAt)}>
              {formatMessageTime(msg.createdAt)}
            </time>
          </span>
        ) : (
          <ClickableAvatar src={msg.avatarUrl} name={msg.username} />
        )}
        <div className="message-body">
          {compact ? (
            moreButton
          ) : (
            <div className="message-meta">
              <span className="message-author">{msg.username}</span>
              <time className="message-time" dateTime={date?.toISOString()} title={formatFullDate(msg.createdAt)}>
                {formatMessageTime(msg.createdAt)}
              </time>
              {msg.editedAt ? <span className="message-edited">(editado)</span> : null}
              {msg.pinnedAt ? (
                <span className="message-pin-mark" title="Mensaje fijado">
                  <Pin size={12} />
                </span>
              ) : null}
              {moreButton}
            </div>
          )}
          <ReplyQuote message={msg} onJump={(id) => void actions.current?.jumpTo(id)} />
          {editingText !== null ? (
            <>
              <textarea
                className="message-edit-input"
                aria-label="Editar mensaje"
                ref={editRef}
                value={editingText}
                maxLength={2000}
                rows={Math.min(8, editingText.split('\n').length)}
                onChange={(e) => actions.current?.edit(msg.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    actions.current?.saveEdit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    actions.current?.cancelEdit();
                  }
                }}
              />
              <span className="message-edit-hint">Intro para guardar · Esc para cancelar</span>
            </>
          ) : (
            msg.content && (
              <div className="message-content">
                {renderChatText(msg.content, { mentionable: mentionableSet, me: myName, everyone: everyoneSet })}
                {compact && msg.editedAt ? <span className="message-edited"> (editado)</span> : null}
              </div>
            )
          )}
          {msg.attachmentUrl &&
            (msg.attachmentUrl.startsWith('/api/stickers/') ? (
              <ChatSticker message={msg} soundsEnabled={soundsEnabled} />
            ) : msg.attachmentUrl.startsWith('/api/files/') ? (
              <ChatFileCard url={msg.attachmentUrl} />
            ) : (
              <ChatImageAttachment url={msg.attachmentUrl} />
            ))}
          <ReactionChips
            reactions={msg.reactions ?? []}
            currentUserId={currentUserId}
            onToggle={(r) => actions.current?.react?.(msg.id, r.stickerId ? { stickerId: r.stickerId } : { emoji: r.emoji ?? r.key })}
          />
        </div>
      </div>
    </Fragment>
  );
});

function TextChatView({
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
  lastReadId = null,
  waitForReadState = false,
  onMarkRead,
  historyLoaded = true,
  hasMoreHistory = false,
  onLoadOlder,
  onHistoryFollowingLatest,
  typingUsers = NO_TYPING,
  typingStore,
  onTyping,
  soundsEnabled = true,
}: TextChatProps) {
  const [showStickers, setShowStickers] = useState(false);
  // Composer contents (text, staged files, reply) belong to the channel on screen; the other
  // channels' drafts wait in chatDrafts until the user comes back to them.
  const narrow = useNarrowScreen();
  const [composer, setComposer] = useState<ChatDraft>(() => (channel ? getChatDraft(channel.id) : EMPTY_DRAFT));
  const { text: draft, staged, replyTo } = composer;
  const composerRef = useRef(composer);
  composerRef.current = composer;
  /** Channel whose draft `composer` holds (null once unmounted: updates then go to the store). */
  const shownChannelRef = useRef<number | null>(channel?.id ?? null);
  const [sending, setSending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ChatMessage | null>(null);
  const [menu, setMenu] = useState<{ msg: ChatMessage; x: number; y: number; image?: string } | null>(null);
  /** Picture opened in the viewer from its context menu. */
  const [viewerSrc, setViewerSrc] = useState<string | null>(null);
  /** A drag that started inside the page (a chat picture, text…): never an attachment. */
  const internalDragRef = useRef(false);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [showPins, setShowPins] = useState(false);
  const longPress = useRef<number | undefined>(undefined);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);
  const editRef = useRef<HTMLTextAreaElement | null>(null);
  const rowActionsRef = useRef<ChatRowActions | null>(null);
  const wasUploading = useRef(false);

  /** Focuses an input with the caret at the end, after the closing menu has released focus. */
  const focusLater = (target: { current: HTMLTextAreaElement | HTMLInputElement | null }) => {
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
  const showMembers = useMembersPanelOpen();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // ---- scroll position, "Nuevos mensajes" and history paging ----
  const channelId = channel?.id ?? null;

  // A sticker that arrives while this channel is open plays its sound once; opening a channel,
  // older pages and other channels never do (their stickers show a muted icon to press instead).
  const soundsEnabledRef = useRef(soundsEnabled);
  soundsEnabledRef.current = soundsEnabled;
  const feedTailRef = useRef<FeedTail | null>(null);
  useEffect(() => {
    if (channelId === null || !historyLoaded) return;
    const previous = feedTailRef.current;
    const live = liveStickerMessages(previous, channelId, messages);
    const lastId = messages[messages.length - 1]?.id ?? 0;
    feedTailRef.current = {
      channelId,
      lastId: Math.max(lastId, previous?.channelId === channelId ? previous.lastId : 0),
    };
    if (!soundsEnabledRef.current) return;
    for (const m of live) {
      void stickerHasSound(stickerIdFromUrl(m.attachmentUrl)!).then((has) => {
        if (has && soundsEnabledRef.current) void playChatStickerSound(m);
      });
    }
  }, [channelId, historyLoaded, messages]);
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(true);
  const historyFollowRef = useRef(onHistoryFollowingLatest);
  historyFollowRef.current = onHistoryFollowingLatest;
  // Loading/scrolling to older messages must not immediately trim those pages
  // just because a smooth scroll begins at (or a short feed is still at) the end.
  const browsingOlderRef = useRef(false);
  /** Newest message the user has seen at the bottom: what is after it counts on the jump button. */
  const [seenUpTo, setSeenUpTo] = useState(0);
  /** The "Nuevos mensajes" line goes before the first message from others after this id. */
  const [divider, setDivider] = useState<{ channelId: number; afterId: number } | null>(null);
  /** Channel that still has to be positioned (last read message or bottom) once loaded. */
  const entryRef = useRef<number | null>(channelId);
  const entryPagesRef = useRef(0);
  /** Channel already positioned on entry (marking as read waits for it). */
  const [positioned, setPositioned] = useState<number | null>(null);
  const scrollToDividerRef = useRef(false);
  /** Distance from the bottom to keep while older messages are inserted above. */
  const restoreRef = useRef<number | null>(null);
  const firstIdRef = useRef<number | undefined>(undefined);
  const lastIdRef = useRef<number | undefined>(undefined);
  const pendingJumpRef = useRef<number | null>(null);
  /** Reading position (first visible message) while not at the bottom, kept on every scroll. */
  const spotRef = useRef<{ channelId: number; anchorId: number; offset: number } | null>(null);
  /** Just restored a reading position: images above it may still be loading, keep it in place. */
  const holdSpotRef = useRef<{ anchorId: number; offset: number; until: number; max: number } | null>(null);
  /** Channel just left (switch or unmount): a pending "mark as read" is sent right away. */
  const leftChannelRef = useRef<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const pageVisible = useAppWindowVisible();
  const lastTypingPingRef = useRef(0);
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null);

  // Older messages about to be inserted above: remember the distance from the bottom while the
  // DOM still shows the old list, so the layout effect can keep the same messages on screen.
  const firstId = messages[0]?.id;
  if (
    feedRef.current &&
    firstId !== firstIdRef.current &&
    firstIdRef.current !== undefined &&
    firstId !== undefined &&
    firstId < firstIdRef.current &&
    restoreRef.current === null
  ) {
    restoreRef.current = feedRef.current.scrollHeight - feedRef.current.scrollTop;
  }

  const myName = currentUser?.username?.toLowerCase() ?? null;
  const mentionable = useMemo(() => {
    const names = new Map<string, string>();
    for (const u of onlineUsers) names.set(u.username.toLowerCase(), u.username);
    for (const m of messages) names.set(m.username.toLowerCase(), m.username);
    return names;
  }, [onlineUsers, messages]);
  const mentionableSetRef = useRef<ReadonlySet<string>>(new Set());
  if (mentionableSetRef.current.size !== mentionable.size ||
      [...mentionable.keys()].some((name) => !mentionableSetRef.current.has(name))) {
    mentionableSetRef.current = new Set(mentionable.keys());
  }
  const mentionableSet = mentionableSetRef.current;
  const everyoneWords = useMentionWords();
  const everyoneSet = useMemo(() => new Set(everyoneWords), [everyoneWords]);
  const mentionOptions = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    // The words for everyone first (they all work the same), then people.
    const words = everyoneWords.filter((w) => w.startsWith(q));
    const people = [...mentionable.entries()]
      .filter(([low]) => low !== myName && low.startsWith(q) && !everyoneSet.has(low))
      .map(([, name]) => name)
      .sort((a, b) => a.localeCompare(b));
    return [...words, ...people].slice(0, 8);
  }, [mention, mentionable, myName, everyoneWords, everyoneSet]);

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

  /**
   * Leaving a channel (refs still describe it): remember whether it was left at the bottom, so it
   * reopens exactly there, and let a pending "mark as read" go out now instead of being lost.
   */
  const rememberBottom = (id: number) => {
    const positionedHere = entryRef.current !== id;
    const last = lastIdRef.current;
    setChatLeftAtBottom(id, positionedHere && atBottomRef.current && last !== undefined ? last : null);
    if (positionedHere) {
      leftChannelRef.current = id;
      // Left while reading older messages: come back to the same message, not to the end.
      const spot = !atBottomRef.current && spotRef.current?.channelId === id ? spotRef.current : null;
      setChatScrollSpot(id, spot && { anchorId: spot.anchorId, offset: spot.offset });
    }
  };

  // Switching channel: park this channel's draft and bring back the other one's. Layout effect,
  // so a send finishing in between already sees the new channel in shownChannelRef.
  useLayoutEffect(() => {
    const prev = shownChannelRef.current;
    if (prev === channelId) return;
    if (prev !== null) {
      setChatDraft(prev, composerRef.current);
      rememberBottom(prev);
    }
    shownChannelRef.current = channelId;
    setComposer(channelId !== null ? getChatDraft(channelId) : EMPTY_DRAFT);
    setEditing(null);
    setMenu(null);
    setShowPins(false);
    setUploadError(null);
    setMention(null);
    window.clearTimeout(longPress.current);
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    // The new channel opens at its last read message (or at the bottom) once loaded.
    entryRef.current = channelId;
    entryPagesRef.current = 0;
    holdSpotRef.current = null;
    pendingJumpRef.current = null;
    restoreRef.current = null;
    firstIdRef.current = undefined;
    lastIdRef.current = undefined;
    atBottomRef.current = true;
    browsingOlderRef.current = false;
    setAtBottom(true);
    setDivider(null);
  }, [channelId]);

  useEffect(() => () => {
    if (channelId !== null) historyFollowRef.current?.(channelId, false);
  }, [channelId]);

  useLayoutEffect(
    () => () => {
      window.clearTimeout(longPress.current);
      if (shownChannelRef.current !== null) {
        setChatDraft(shownChannelRef.current, composerRef.current);
        rememberBottom(shownChannelRef.current);
      }
      shownChannelRef.current = null;
    },
    [],
  );

  const scrollToBottom = () => {
    const feed = feedRef.current;
    if (feed) feed.scrollTop = feed.scrollHeight;
    atBottomRef.current = true;
    setAtBottom(true);
    browsingOlderRef.current = false;
    if (channelId !== null && entryRef.current === null && !loadingOlderRef.current) historyFollowRef.current?.(channelId, true);
    const last = messages[messages.length - 1];
    if (last) setSeenUpTo((v) => Math.max(v, last.id));
  };

  const flashMessage = (el: HTMLElement) => {
    browsingOlderRef.current = true;
    if (channelId !== null) historyFollowRef.current?.(channelId, false);
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    el.classList.add('message-flash');
    window.setTimeout(() => el.classList.remove('message-flash'), 1600);
  };

  const findRow = (id: number) => feedRef.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`) ?? null;

  const loadOlder = async (before?: number): Promise<ChatMessage[]> => {
    if (!onLoadOlder || loadingOlderRef.current) return [];
    browsingOlderRef.current = true;
    if (channelId !== null) historyFollowRef.current?.(channelId, false);
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      return await (before === undefined ? onLoadOlder() : onLoadOlder(before));
    } finally {
      if (shownChannelRef.current === channelId) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
        if (channelId !== null && atBottomRef.current && !browsingOlderRef.current && entryRef.current === null) {
          historyFollowRef.current?.(channelId, true);
        }
      }
    }
  };

  // Positioning after every change of the list: keep the view steady when older messages are
  // inserted, finish a pending jump, open a channel at its last read message, and follow new
  // messages only when the user was already at the bottom (or sent them).
  useLayoutEffect(() => {
    const feed = feedRef.current;
    const first = messages[0]?.id;
    const last = messages[messages.length - 1];
    const prevFirst = firstIdRef.current;
    const prevLast = lastIdRef.current;
    firstIdRef.current = first;
    lastIdRef.current = last?.id;
    if (!feed || channelId === null) return;

    if (restoreRef.current !== null) {
      feed.scrollTop = feed.scrollHeight - restoreRef.current;
      restoreRef.current = null;
    }

    if (scrollToDividerRef.current) {
      scrollToDividerRef.current = false;
      const line = feed.querySelector<HTMLElement>('.chat-new-divider');
      if (line) feed.scrollTop = Math.max(0, line.offsetTop - feed.offsetTop - 48);
      else feed.scrollTop = feed.scrollHeight;
      const dist = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
      atBottomRef.current = dist < NEAR_BOTTOM_PX;
      setAtBottom(atBottomRef.current);
      if (!atBottomRef.current) browsingOlderRef.current = false;
      return;
    }

    if (pendingJumpRef.current !== null) {
      const el = findRow(pendingJumpRef.current);
      if (el) {
        pendingJumpRef.current = null;
        flashMessage(el);
        return;
      }
    }

    if (entryRef.current === channelId) {
      if (!historyLoaded || waitForReadState) return;
      // Coming back to a channel left mid-history: the same message at the same height.
      const spot = getChatScrollSpot(channelId);
      const anchor = spot ? findRow(spot.anchorId) : null;
      if (spot && anchor) {
        entryRef.current = null;
        setPositioned(channelId);
        feed.scrollTop += anchor.getBoundingClientRect().top - feed.getBoundingClientRect().top - spot.offset;
        const dist = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
        atBottomRef.current = dist < NEAR_BOTTOM_PX;
        setAtBottom(atBottomRef.current);
        spotRef.current = { channelId, ...spot };
        holdSpotRef.current = { ...spot, until: Date.now() + RESTORE_HOLD_MS, max: Date.now() + RESTORE_HOLD_MAX_MS };
        const marker = Math.max(lastReadId ?? 0, getChatLeftAtBottom(channelId) ?? 0);
        if (marker > 0 && messages.some((m) => m.id > marker && m.userId !== currentUserId)) {
          setDivider({ channelId, afterId: marker });
        }
        setSeenUpTo(marker);
        return;
      }
      // Left at the bottom last time: what was on screen then counts as read too.
      const marker = Math.max(lastReadId ?? 0, getChatLeftAtBottom(channelId) ?? 0);
      const firstUnread = messages.find((m) => m.id > marker && m.userId !== currentUserId);
      // The last read message is older than what is loaded: fetch a few pages first.
      if (
        firstUnread &&
        marker > 0 &&
        firstUnread === messages[0] &&
        hasMoreHistory &&
        onLoadOlder &&
        entryPagesRef.current < MAX_ENTRY_PAGES
      ) {
        if (!loadingOlderRef.current) {
          entryPagesRef.current += 1;
          void loadOlder();
        }
        return;
      }
      entryRef.current = null;
      setPositioned(channelId);
      if (marker > 0 && firstUnread) {
        setDivider({ channelId, afterId: marker });
        setSeenUpTo(marker);
        scrollToDividerRef.current = true;
      } else {
        scrollToBottom();
      }
      return;
    }

    if (last && last.id !== prevLast && prevLast !== undefined && last.id > prevLast) {
      if ((atBottomRef.current && !browsingOlderRef.current) || last.userId === currentUserId) scrollToBottom();
    } else if (first !== undefined && prevFirst !== undefined && first > prevFirst && atBottomRef.current) {
      // The store released old rows above the live tail.
      feed.scrollTop = feed.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, channelId, historyLoaded, waitForReadState, lastReadId, hasMoreHistory, divider]);

  // Content that grows after positioning (images, stickers, link previews, fonts, the composer
  // shrinking the list…) must not leave the view a bit above the end: while at the bottom, stay
  // glued to it. A ResizeObserver watches the list and every row; `load` covers old browsers.
  useEffect(() => {
    const feed = feedRef.current;
    if (!feed) return;
    const stick = () => {
      const hold = holdSpotRef.current;
      const now = Date.now();
      const holding =
        !!hold && (now < hold.until || (now < hold.max && feed.querySelector('[data-media-pending]') !== null));
      if (hold && holding && !atBottomRef.current) {
        const row = feed.querySelector<HTMLElement>(`[data-message-id="${hold.anchorId}"]`);
        if (row) feed.scrollTop += row.getBoundingClientRect().top - feed.getBoundingClientRect().top - hold.offset;
        return;
      }
      if (atBottomRef.current && entryRef.current === null && restoreRef.current === null && pendingJumpRef.current === null) {
        feed.scrollTop = feed.scrollHeight;
      }
    };
    feed.addEventListener('load', stick, true);
    // The reader taking over (wheel, touch, click, keys) ends the hold at once.
    const release = () => {
      holdSpotRef.current = null;
    };
    const userInput = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const type of userInput) feed.addEventListener(type, release, { passive: true });
    let resize: ResizeObserver | null = null;
    let rows: MutationObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(stick);
      resize = ro;
      ro.observe(feed);
      for (const child of Array.from(feed.children)) ro.observe(child);
      if (typeof MutationObserver !== 'undefined') {
        rows = new MutationObserver((records) => {
          for (const r of records) {
            r.addedNodes.forEach((n) => n instanceof Element && ro.observe(n));
            r.removedNodes.forEach((n) => n instanceof Element && ro.unobserve(n));
          }
        });
        rows.observe(feed, { childList: true });
      }
    }
    return () => {
      feed.removeEventListener('load', stick, true);
      for (const type of userInput) feed.removeEventListener(type, release);
      resize?.disconnect();
      rows?.disconnect();
    };
  }, [channelId]);

  // Seen the bottom: move the read marker to the newest message (after a short pause).
  // (The callback lives in a ref: a parent re-rendering must not restart the pause.)
  const onMarkReadRef = useRef(onMarkRead);
  onMarkReadRef.current = onMarkRead;
  const canMarkRead = !!onMarkRead;
  const newestId = messages[messages.length - 1]?.id;
  useEffect(() => {
    // Cleanups (and their flush of the channel just left) ran already: forget it.
    leftChannelRef.current = null;
    if (!canMarkRead || channelId === null || newestId === undefined) return;
    if (!atBottom || !pageVisible || positioned !== channelId) return;
    if (lastReadId !== null && newestId <= lastReadId) return;
    // Bound to this channel: the parent's callback marks whichever channel is active.
    const markHere = onMarkReadRef.current;
    let pending = true;
    const timer = window.setTimeout(() => {
      pending = false;
      onMarkReadRef.current?.(newestId);
    }, MARK_READ_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      // Left the channel while sitting at the bottom: it was seen, mark it now.
      if (pending && leftChannelRef.current === channelId) {
        leftChannelRef.current = null;
        markHere?.(newestId);
      }
    };
  }, [canMarkRead, channelId, newestId, atBottom, pageVisible, lastReadId, positioned]);

  // Grow the composer with its text (Shift+Enter adds lines), up to a limit.
  useLayoutEffect(() => {
    const el = draftRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // Vacío, manda la altura de una línea: si el texto de ayuda no cabe en una línea, no estira la caja.
    if (!draft) return;
    if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, MAX_COMPOSER_PX)}px`;
  }, [draft, channelId]);

  // Any drag that starts in the page is internal; one from the desktop never fires dragstart here.
  useEffect(() => {
    const start = (e: Event) => {
      if (!e.defaultPrevented) internalDragRef.current = true;
    };
    const end = () => {
      internalDragRef.current = false;
    };
    document.addEventListener('dragstart', start);
    document.addEventListener('dragend', end);
    document.addEventListener('drop', end);
    document.addEventListener('pointerdown', end, true);
    return () => {
      document.removeEventListener('dragstart', start);
      document.removeEventListener('dragend', end);
      document.removeEventListener('drop', end);
      document.removeEventListener('pointerdown', end, true);
    };
  }, []);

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

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const file = pastedFile(e.clipboardData, (type) => type.startsWith('image/'));
    if (!file) return;
    e.preventDefault();
    void stageFile(file);
  };

  const canAttach = wsConnected && !uploading;
  // Files from outside the page only: pictures, videos or stickers dragged from this same chat
  // would be sent again to it.
  const hasFiles = (e: DragEvent) =>
    !internalDragRef.current && Array.from(e.dataTransfer?.types ?? []).includes('Files');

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

  /** Scrolls to a message (quoted or pinned), loading older history until it shows up. */
  const jumpTo = async (id: number) => {
    const el = findRow(id);
    if (el) {
      flashMessage(el);
      return;
    }
    const oldest = messages[0]?.id;
    if (!onLoadOlder || !hasMoreHistory || oldest === undefined || id > oldest) {
      setUploadError('Ese mensaje ya no está en el historial.');
      return;
    }
    const target = channel.id;
    let before = oldest;
    for (let i = 0; i < MAX_JUMP_PAGES; i += 1) {
      const page = await loadOlder(before);
      if (shownChannelRef.current !== target) return;
      if (page.some((m) => m.id === id)) {
        // Already rendered, or about to be: the layout effect finishes the jump then.
        const row = findRow(id);
        if (row) flashMessage(row);
        else pendingJumpRef.current = id;
        return;
      }
      if (page.length === 0 || page[0]!.id < id || page[0]!.id >= before) break;
      before = page[0]!.id;
    }
    setUploadError('No se encontró ese mensaje en el historial.');
  };

  /** First message visible at the top of the feed and its distance (px) from the top. */
  const readingSpot = (feed: HTMLElement, id: number) => {
    const rows = feed.querySelectorAll<HTMLElement>('[data-message-id]');
    const top = feed.getBoundingClientRect().top;
    let lo = 0;
    let hi = rows.length - 1;
    if (hi < 0) return null;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid]!.getBoundingClientRect().bottom > top) hi = mid;
      else lo = mid + 1;
    }
    const row = rows[lo]!;
    const anchorId = Number(row.dataset.messageId);
    return Number.isFinite(anchorId) ? { channelId: id, anchorId, offset: row.getBoundingClientRect().top - top } : null;
  };

  const handleScroll = () => {
    const feed = feedRef.current;
    if (!feed) return;
    const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < NEAR_BOTTOM_PX;
    if (!bottom) browsingOlderRef.current = false;
    if (bottom !== atBottomRef.current) {
      atBottomRef.current = bottom;
      setAtBottom(bottom);
    }
    if (bottom) {
      const last = messages[messages.length - 1];
      if (last && last.id > seenUpTo) setSeenUpTo(last.id);
    }
    if (channelId !== null && entryRef.current === null) {
      spotRef.current = bottom ? null : readingSpot(feed, channelId);
    }
    if (channelId !== null && entryRef.current === null && !loadingOlderRef.current && pendingJumpRef.current === null) {
      historyFollowRef.current?.(channelId, bottom && !browsingOlderRef.current);
    }
    if (feed.scrollTop < LOAD_OLDER_PX && hasMoreHistory && entryRef.current === null && !loadingOlderRef.current) {
      void loadOlder();
    }
  };

  /** First unread message at the time the channel was opened: "Nuevos mensajes" goes above it. */
  const dividerBeforeId =
    divider?.channelId === channel.id
      ? messages.find((m) => m.id > divider.afterId && m.userId !== currentUserId)?.id
      : undefined;

  /** Messages from others below what the user has seen (shown on the "go to bottom" button). */
  const unseenBelow = atBottom ? 0 : messages.filter((m) => m.id > seenUpTo && m.userId !== currentUserId).length;

  const editLastOwnMessage = (): boolean => {
    if (!onEditMessage || currentUserId === undefined) return false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.userId === currentUserId && m.content && !m.attachmentUrl) {
        setEditing({ id: m.id, text: m.content });
        return true;
      }
    }
    return false;
  };

  const updateMentionFor = (text: string, caret: number) => {
    const found = mentionAtCaret(text, caret);
    setMention((prev) =>
      found ? { ...found, index: prev && prev.start === found.start ? prev.index : 0 } : null,
    );
  };

  const pickMention = (name: string) => {
    const el = draftRef.current;
    if (!mention || !el) return;
    const caret = el.selectionStart ?? draft.length;
    const next = `${draft.slice(0, mention.start)}@${name} ${draft.slice(caret)}`;
    setDraft(next);
    setMention(null);
    const pos = mention.start + name.length + 2;
    window.setTimeout(() => {
      el.focus();
      el.setSelectionRange?.(pos, pos);
    }, 0);
  };

  const handleDraftChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const text = e.target.value;
    setDraft(text);
    updateMentionFor(text, e.target.selectionStart ?? text.length);
    if (text.trim() && onTyping) {
      const now = Date.now();
      if (now - lastTypingPingRef.current > TYPING_PING_MS) {
        lastTypingPingRef.current = now;
        onTyping();
      }
    }
  };

  const handleDraftKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (mention && mentionOptions.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setMention({ ...mention, index: (mention.index + step + mentionOptions.length) % mentionOptions.length });
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickMention(mentionOptions[mention.index] ?? mentionOptions[0]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMention(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const form = e.currentTarget.form;
      if (form?.requestSubmit) form.requestSubmit();
      else form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      return;
    }
    if (e.key === 'ArrowUp' && !draft && staged.length === 0) {
      if (editLastOwnMessage()) e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      if (replyTo) {
        e.preventDefault();
        setReplyTo(null);
      } else if (!atBottom) {
        e.preventDefault();
        scrollToBottom();
      }
    }
  };

  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';

  const openMenu = (msg: ChatMessage, x: number, y: number, image?: string) => setMenu({ msg, x, y, image });
  const closeMenu = () => setMenu(null);

  const menuActions = (msg: ChatMessage, image?: string): MenuAction[] => {
    const actions: MenuAction[] = [];
    const isAuthor = currentUserId !== undefined && msg.userId === currentUserId;
    const run = (fn: () => void) => () => {
      closeMenu();
      fn();
    };
    if (image) {
      if (canWriteImageToClipboard()) {
        actions.push({
          id: 'copy-image',
          label: 'Copiar imagen',
          icon: <Copy size={16} />,
          onSelect: run(() => {
            copyImageToClipboard(image).then(
              () => feedback('copy'),
              () => {
                setUploadError('No se pudo copiar la imagen.');
                feedback('error');
              },
            );
          }),
        });
      }
      actions.push({ id: 'view-image', label: 'Abrir en el visor', icon: <Maximize2 size={16} />, onSelect: run(() => setViewerSrc(image)) });
      actions.push({
        id: 'download-image',
        label: 'Descargar imagen',
        icon: <Download size={16} />,
        onSelect: run(() => {
          const a = document.createElement('a');
          a.href = image;
          a.download = '';
          a.rel = 'noopener';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }),
      });
    }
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

  rowActionsRef.current = {
    openMenu,
    jumpTo,
    edit: (id, text) => setEditing({ id, text }),
    saveEdit,
    cancelEdit: () => { setEditing(null); focusLater(draftRef); },
    react: onReact,
  };
  const today = dayKey(new Date());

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
            className={`btn-ghost btn-sm members-toggle ${showMembers ? 'active' : ''}`}
            onClick={toggleMembersPanel}
            aria-label={showMembers ? 'Ocultar miembros' : 'Mostrar miembros'}
            aria-expanded={showMembers}
            title={showMembers ? 'Ocultar miembros' : 'Mostrar miembros'}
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
                    void jumpTo(pin.id);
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

        <div className="message-feed-wrap">
        <div
          className="message-feed"
          role="log"
          aria-label={`Mensajes de #${channel.name}`}
          onWheel={handleWheel}
          onScroll={handleScroll}
          onDragStart={(e) => {
            // Media in the chat (pictures, videos, stickers and their links) is not draggable.
            if ((e.target as Element).closest?.('img, video, .chat-video-wrap, .chat-file-card, .chat-sticker-wrap, .chat-image-wrap')) {
              e.preventDefault();
            }
          }}
          ref={feedRef}
        >
          {loadingOlder && (
            <div className="chat-history-loading" role="status">
              Cargando mensajes anteriores…
            </div>
          )}
          {messages.length === 0 || (!hasMoreHistory && historyLoaded) ? (
            <div className="chat-welcome">
              <div className="chat-welcome-icon">
                <Hash size={28} />
              </div>
              <h3>Bienvenido a #{channel.name}</h3>
              <p>Este es el comienzo del historial persistente de este canal.</p>
            </div>
          ) : null}
          {messages.map((msg, idx) => (
            <ChatMessageRow
              key={msg.id}
              msg={msg}
              prev={messages[idx - 1]}
              showDivider={msg.id === dividerBeforeId}
              menuOpen={menu?.msg.id === msg.id}
              editingText={editing?.id === msg.id ? editing.text : null}
              currentUserId={currentUserId}
              myName={myName}
              // Names only matter to text with an «@»: someone coming online must not repaint
              // (and re-parse) every other row.
              mentionableSet={msg.content.includes('@') ? mentionableSet : NO_NAMES}
              everyoneWords={everyoneWords}
              everyoneSet={everyoneSet}
              today={today}
              actions={rowActionsRef}
              editRef={editRef}
              longPress={longPress}
              soundsEnabled={soundsEnabled}
            />
          ))}
        </div>
        {!atBottom && messages.length > 0 && (
          <button
            type="button"
            className={`chat-jump-bottom${unseenBelow > 0 ? ' has-new' : ''}`}
            onClick={() => {
              scrollToBottom();
              focusLater(draftRef);
            }}
            aria-label={unseenBelow > 0 ? `Ir al final, ${unseenBelow} mensajes nuevos` : 'Ir al final'}
            title="Ir al final (Esc)"
          >
            {unseenBelow > 0 && (
              <span className="badge badge-unread" aria-hidden="true">
                {unseenBelow > 99 ? '99+' : unseenBelow}
              </span>
            )}
            <span>{unseenBelow > 0 ? 'Nuevos' : 'Ir al final'}</span>
            <ArrowDown size={16} />
          </button>
        )}
        </div>

        {typingStore ? (
          <LiveChatTyping store={typingStore} channelId={channel?.id ?? null} />
        ) : (
          <ChatTyping users={typingUsers} />
        )}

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
          {mention && mentionOptions.length > 0 && (
            <ul className="mention-picker" role="listbox" aria-label="Mencionar a">
              {mentionOptions.map((name, i) => (
                <li
                  key={name}
                  role="option"
                  aria-selected={i === mention.index}
                  className={i === mention.index ? 'active' : undefined}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMention(name);
                  }}
                >
                  @{name}
                  {everyoneSet.has(name) && <span className="mention-picker-hint">avisa a todos</span>}
                </li>
              ))}
            </ul>
          )}
          <textarea
            ref={draftRef}
            rows={1}
            value={draft}
            onChange={handleDraftChange}
            onKeyDown={handleDraftKeyDown}
            onSelect={(e) => updateMentionFor(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
            onBlur={() => setMention(null)}
            onPaste={handlePaste}
            maxLength={2000}
            aria-label={`Mensaje para #${channel.name}`}
            placeholder={
              wsConnected
                ? narrow
                  ? `Mensaje a #${channel.name}`
                  : `Enviar mensaje a #${channel.name} (pega o arrastra archivos)`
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
          actions={menuActions(menu.msg, menu.image)}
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

      {viewerSrc && <ImageLightbox src={viewerSrc} alt="Imagen adjunta" onClose={() => setViewerSrc(null)} />}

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
    </div>
  );
}

/** Memo: App se repinta con cada evento del WS; el chat solo cuando cambian sus props. */
export const TextChat = memo(TextChatView);
