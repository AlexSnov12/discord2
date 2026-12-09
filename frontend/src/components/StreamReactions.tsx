import { useCallback, useEffect, useState } from 'react';
import { Smile } from 'lucide-react';
import { StickerPicker } from './StickerPicker.js';
import { StickerReactionLayer, useCooldownSeconds } from './StickerReactionLayer.js';
import type { StickerReaction, User } from '../types/discord.js';

export interface StreamReactionsConfig {
  streamId: string;
  subscribe: (listener: (reaction: StickerReaction) => void) => () => void;
  soundsEnabled: boolean;
  user: User | null;
  cooldownUntil: number;
  onReact: (stickerId: string, streamId?: string) => void;
}

/** Gestiona el selector de stickers y el contador de espera asociados a una transmisión. */
export function useStreamReactions(
  reactions: StreamReactionsConfig | undefined,
  isHiddenByFullscreen: boolean,
) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const cooldownSec = useCooldownSeconds(reactions?.cooldownUntil ?? 0);
  const hasReactions = Boolean(reactions);

  useEffect(() => {
    if (!hasReactions || isHiddenByFullscreen) {
      setPickerOpen(false);
    }
  }, [hasReactions, isHiddenByFullscreen]);

  const closePicker = useCallback(() => setPickerOpen(false), []);
  const togglePicker = useCallback(() => setPickerOpen((v) => !v), []);

  return { pickerOpen, cooldownSec, closePicker, togglePicker };
}

/** Botón "Reaccionar" para la barra de una transmisión (o su tarjeta de estado sin vista previa). */
export function StreamReactionButton({
  pickerOpen,
  cooldownSec,
  onToggle,
}: {
  pickerOpen: boolean;
  cooldownSec: number;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`icon-btn-sm stream-react-btn${pickerOpen ? ' active' : ''}`}
      aria-label="Reaccionar con sticker"
      aria-expanded={pickerOpen}
      title={
        cooldownSec > 0
          ? `Reaccionar con sticker (${cooldownSec} s)`
          : 'Reaccionar con sticker'
      }
      onMouseDown={(e) => {
        if (pickerOpen) e.stopPropagation();
      }}
      onClick={onToggle}
    >
      <Smile size={14} aria-hidden="true" />
      {cooldownSec > 0 && <span className="stream-react-cooldown">({cooldownSec} s)</span>}
    </button>
  );
}

/**
 * Capa de reacciones (arriba a la derecha) y selector de stickers anclado fuera del recorte
 * `overflow: hidden` de la transmisión.
 */
export function StreamReactionOverlay({
  reactions,
  pickerOpen,
  cooldownSec,
  onClosePicker,
}: {
  reactions: StreamReactionsConfig;
  pickerOpen: boolean;
  cooldownSec: number;
  onClosePicker: () => void;
}) {
  return (
    <>
      <StickerReactionLayer
        subscribe={reactions.subscribe}
        soundsEnabled={reactions.soundsEnabled}
        accept={(r) => r.streamId === reactions.streamId}
        scatter
      />
      {pickerOpen && (
        <div className="stream-picker-anchor">
          <StickerPicker
            user={reactions.user}
            layout="bar"
            disabled={cooldownSec > 0}
            notice={
              cooldownSec > 0
                ? `Espera ${cooldownSec} s para volver a reaccionar`
                : 'Un sticker cada 5 s'
            }
            onClose={onClosePicker}
            onPick={(sticker) => {
              reactions.onReact(sticker.id, reactions.streamId);
              onClosePicker();
            }}
          />
        </div>
      )}
    </>
  );
}
