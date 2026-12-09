import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { AudioMixerPanel } from './AudioMixerPanel.js';

const FOCUSABLE = 'input, button:not([disabled])';

/** Call bar button with a popover holding the audio mixer (same faders as Settings › Audio). */
export function MixerMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    popoverRef.current?.querySelector<HTMLElement>('input')?.focus();
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (e.key === 'Tab' && popoverRef.current) {
      const items = Array.from(popoverRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <div className="mixer-anchor" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={`control-btn ${open ? 'active' : ''}`.trim()}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Mezcla de audio"
        title="Mezcla de audio"
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={18} aria-hidden="true" />
        <span>Mezcla</span>
      </button>
      {open && (
        <div ref={popoverRef} className="mixer-popover" role="dialog" aria-label="Mezcla de audio">
          <AudioMixerPanel compact />
        </div>
      )}
    </div>
  );
}
