import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Copy, CornerUpLeft, Pencil, Pin, PinOff, Smile, Sticker, Trash2 } from 'lucide-react';
import type { StickerInfo, User } from '../types/discord.js';
import { StickerPicker } from './StickerPicker.js';

export const QUICK_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

const EMOJI_GROUPS: Array<{ label: string; emojis: string[] }> = [
  { label: 'Caras', emojis: '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😜 🤪 🤔 🤨 😐 😑 😶 🙄 😏 😴 😎 🤓 😕 😟 🙁 😮 😲 😳 🥺 😢 😭 😤 😡 🤯 😱 🥵 🥶 🤮 🤒'.split(' ') },
  { label: 'Gestos', emojis: '👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🖐️ 👏 🙌 👐 🤝 🙏 💪 👀 🫡 🫶'.split(' ') },
  { label: 'Símbolos', emojis: '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 ✨ ⭐ 🔥 💯 ✅ ❌ ❓ ❗ 🎉 🎊 🎁 🏆 💀 👻 💩 🎮 🎵 🍕 🍺 ☕ 🚀'.split(' ') },
];

export interface MenuAction {
  id: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  onSelect: () => void;
}

interface MessageMenuProps {
  x: number;
  y: number;
  actions: MenuAction[];
  user: User | null;
  onReactEmoji: (emoji: string) => void;
  onReactSticker: (sticker: StickerInfo) => void;
  onClose: () => void;
}

const MARGIN = 8;

/** Context menu of a chat message: quick reactions, emoji / sticker pickers and actions. */
export function MessageMenu({ x, y, actions, user, onReactEmoji, onReactSticker, onClose }: MessageMenuProps) {
  const [view, setView] = useState<'main' | 'emoji' | 'sticker'>('main');
  const [pos, setPos] = useState({ left: x, top: y });
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Keep the menu inside the viewport (re-measured whenever its content changes).
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const left = Math.max(MARGIN, Math.min(x, window.innerWidth - width - MARGIN));
    const top = Math.max(MARGIN, Math.min(y, window.innerHeight - height - MARGIN));
    setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
  }, [x, y, view]);

  // Focus the first item, and close on outside click / scroll / resize.
  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [view]);

  useEffect(() => {
    const onDown = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) onClose();
    };
    const close = () => onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('contextmenu', onDown, true);
    window.addEventListener('resize', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('contextmenu', onDown, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('blur', close);
    };
  }, [onClose]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (view !== 'main') setView('main');
      else onClose();
      return;
    }
    if (view === 'sticker') return; // the sticker picker handles its own keys
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
    else if (e.key === 'ArrowUp') next = index <= 0 ? items.length - 1 : index - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'ArrowRight' && view === 'main' && index >= 0 && index < QUICK_EMOJIS.length + 1) {
      next = (index + 1) % (QUICK_EMOJIS.length + 1);
    } else if (e.key === 'ArrowLeft' && view === 'main' && index >= 0 && index < QUICK_EMOJIS.length + 1) {
      next = (index + QUICK_EMOJIS.length) % (QUICK_EMOJIS.length + 1);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      next = e.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : (index + 1) % items.length;
    }
    if (next >= 0) {
      e.preventDefault();
      items[next]!.focus();
    }
  };

  const emojiButton = (emoji: string) => (
    <button
      key={emoji}
      type="button"
      role="menuitem"
      className="msg-menu-emoji"
      aria-label={`Reaccionar con ${emoji}`}
      onClick={() => onReactEmoji(emoji)}
    >
      {emoji}
    </button>
  );

  return createPortal(
    <div
      ref={menuRef}
      className="msg-menu"
      role="menu"
      aria-label="Acciones del mensaje"
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={onKeyDown}
    >
      {view === 'main' && (
        <>
          <div className="msg-menu-quick">
            {QUICK_EMOJIS.map(emojiButton)}
            <button type="button" role="menuitem" className="msg-menu-emoji" aria-label="Más emojis" title="Más emojis" onClick={() => setView('emoji')}>
              <Smile size={18} />
            </button>
          </div>
          <button type="button" role="menuitem" className="msg-menu-item" onClick={() => setView('sticker')}>
            <Sticker size={16} />
            <span>Reaccionar con sticker…</span>
          </button>
          <div className="msg-menu-sep" role="separator" />
          {actions.map((a) => (
            <button
              key={a.id}
              type="button"
              role="menuitem"
              className={`msg-menu-item${a.danger ? ' danger' : ''}`}
              onClick={a.onSelect}
            >
              {a.icon}
              <span>{a.label}</span>
            </button>
          ))}
        </>
      )}
      {view === 'emoji' && (
        <div className="msg-menu-emoji-grid" aria-label="Selector de emojis">
          {EMOJI_GROUPS.map((group) => (
            <section key={group.label}>
              <h4>{group.label}</h4>
              <div>{group.emojis.map(emojiButton)}</div>
            </section>
          ))}
        </div>
      )}
      {view === 'sticker' && (
        <div className="msg-menu-sticker">
          <StickerPicker user={user} onClose={() => setView('main')} onPick={onReactSticker} />
        </div>
      )}
    </div>,
    document.body,
  );
}

export const MENU_ICONS = {
  reply: <CornerUpLeft size={16} />,
  edit: <Pencil size={16} />,
  copy: <Copy size={16} />,
  pin: <Pin size={16} />,
  unpin: <PinOff size={16} />,
  delete: <Trash2 size={16} />,
};
