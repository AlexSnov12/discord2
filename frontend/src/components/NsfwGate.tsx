import { useEffect, useId, useRef, useState } from 'react';
import { Hash } from 'lucide-react';
import type { Channel } from '../types/discord.js';
import { EmptyState } from './ui/EmptyState.js';

interface NsfwGateProps {
  channel: Channel;
  /** False while the list of accepted NSFW channels is still loading (shows a loading state). */
  ready: boolean;
  /** «Entrar»: remembers the choice (on the server) and opens the channel. */
  onAccept: () => Promise<void> | void;
  /** «Volver»: back to where the user was before. */
  onBack: () => void;
}

/**
 * Warning shown instead of a NSFW text channel the first time the user opens it.
 * Nothing of the channel (messages, attachments, stickers, pins) is requested until «Entrar».
 */
export function NsfwGate({ channel, ready, onAccept, onBack }: NsfwGateProps) {
  const titleId = useId();
  const textId = useId();
  const [busy, setBusy] = useState(false);
  const backRef = useRef<HTMLButtonElement>(null);

  // The safe choice gets the focus, so pressing Enter by mistake never opens the channel.
  useEffect(() => {
    if (ready) backRef.current?.focus();
  }, [ready, channel.id]);

  const accept = async () => {
    setBusy(true);
    try {
      await onAccept();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="chat-layout nsfw-gate-view">
      <div className="chat-main">
        <header className="stage-header">
          <div className="stage-title">
            <Hash size={20} className="muted-icon" />
            <h2>{channel.name}</h2>
            <span className="badge badge-nsfw">NSFW</span>
          </div>
        </header>
        {ready ? (
          <section
            className="empty-state-mx nsfw-gate"
            role="alertdialog"
            aria-modal="false"
            aria-labelledby={titleId}
            aria-describedby={textId}
          >
            <span className="nsfw-gate-mark" aria-hidden="true">
              +18
            </span>
            <h3 id={titleId} className="empty-state-title">
              Canal para adultos
            </h3>
            <p id={textId} className="empty-state-text">
              Este canal puede contener contenido para adultos. ¿Seguro que quieres entrar?
            </p>
            <div className="empty-state-actions">
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void accept()}>
                {busy ? 'Entrando…' : 'Entrar'}
              </button>
              <button ref={backRef} type="button" className="btn-ghost" disabled={busy} onClick={onBack}>
                Volver
              </button>
            </div>
          </section>
        ) : (
          <EmptyState art="tape" title="Rebobinando" description="Comprobando el canal…" busy />
        )}
      </div>
    </div>
  );
}
