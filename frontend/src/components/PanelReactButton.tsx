import { useState } from 'react';
import type { User } from '../types/discord.js';
import { StickerPicker } from './StickerPicker.js';
import { StreamReactionButton } from './StreamReactions.js';
import { useCooldownSeconds } from './StickerReactionLayer.js';

export interface PanelReactions {
  user: User | null;
  cooldownUntil: number;
  onReact: (stickerId: string) => void;
}

/** Botón «Reaccionar» con su selector de stickers; `opens` indica hacia dónde se abre. */
export function PanelReactButton({
  reactions,
  opens = 'down',
  className = '',
  onOpenChange,
}: {
  reactions: PanelReactions;
  opens?: 'up' | 'down';
  className?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenState] = useState(false);
  const cooldownSec = useCooldownSeconds(reactions.cooldownUntil);
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  return (
    <span className={`panel-react-anchor opens-${opens} ${className}`}>
      <StreamReactionButton pickerOpen={open} cooldownSec={cooldownSec} onToggle={() => setOpen(!open)} />
      {open && (
        <StickerPicker
          user={reactions.user}
          disabled={cooldownSec > 0}
          notice={cooldownSec > 0 ? `Espera ${cooldownSec} s para volver a reaccionar` : 'Un sticker cada 5 s'}
          onClose={() => setOpen(false)}
          onPick={(sticker) => {
            reactions.onReact(sticker.id);
            setOpen(false);
          }}
        />
      )}
    </span>
  );
}
