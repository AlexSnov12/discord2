import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Users } from 'lucide-react';
import { Avatar } from './Avatar.js';
import { EmptyState } from './ui/EmptyState.js';
import type { PresenceUser } from '../types/discord.js';

/**
 * «Escuchando · N»: quién está unido ahora mismo a la reproducción de la playlist (presencia
 * `playlistListening` del WS). Botón de la cabecera que despliega la lista.
 */
export function PlaylistListeners({ listeners }: { listeners: PresenceUser[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const count = listeners.length;
  const label = count === 1 ? '1 persona escuchando la playlist' : `${count} personas escuchando la playlist`;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (open && e.key === 'Escape') {
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <div className="playlist-listeners" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={`btn-ghost btn-sm${open ? ' active' : ''}`}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Escuchando: ${label}`}
        title={label}
        onClick={() => setOpen((v) => !v)}
      >
        <Users size={14} aria-hidden="true" />
        <span>Escuchando</span>
        <b className="playlist-listeners-count" aria-hidden="true">
          {count}
        </b>
      </button>
      {open && (
        <div id={panelId} className="playlist-listeners-panel" role="region" aria-label="Quién escucha la playlist">
          <h3 className="playlist-listeners-title">Escuchando ahora</h3>
          {count === 0 ? (
            <EmptyState
              art="blank-tape"
              compact
              title="Nadie en la pista"
              description="Quien se una a la reproducción aparecerá aquí."
            />
          ) : (
            <ul className="playlist-listeners-list">
              {listeners.map((u) => (
                <li key={u.userId}>
                  <Avatar src={u.avatarUrl ?? null} name={u.username} className="xs" />
                  <span className="playlist-listeners-name" title={u.username}>
                    {u.username}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
