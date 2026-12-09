import { useEffect, useRef, useState } from 'react';
import { Music2 } from 'lucide-react';
import type { OverlayWidgetProps } from '../registry.js';
import { TOPIC_PLAYLIST, type OverlayPlaylistTopic } from '../topics.js';

export const NOW_PLAYING_MS = 5000;

/** Short toast when the shared playlist changes track. */
export function NowPlayingWidget({ feed, editing }: OverlayWidgetProps) {
  const playlist = feed.topics[TOPIC_PLAYLIST] as OverlayPlaylistTopic | null | undefined;
  const received = playlist !== undefined;
  const currentId = playlist?.isPlaying ? (playlist.current?.id ?? null) : null;
  const lastId = useRef<string | null | undefined>(undefined);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!received) return;
    // The first snapshot after (re)loading the overlay is not a track change.
    if (lastId.current === undefined) {
      lastId.current = currentId;
      return;
    }
    if (currentId === lastId.current) return;
    lastId.current = currentId;
    if (currentId === null) {
      setVisible(false);
      return;
    }
    setVisible(true);
    const t = setTimeout(() => setVisible(false), NOW_PLAYING_MS);
    return () => clearTimeout(t);
  }, [currentId, received]);

  const current = playlist?.current ?? null;
  if (!(visible && current) && !editing) return null;
  if (!current) return <div className="ov-card ov-placeholder">Ahora suena</div>;
  return (
    <section className="ov-card ov-now-playing" role="status" aria-label="Ahora suena">
      <Music2 size={18} aria-hidden="true" className="ov-np-icon" />
      <div className="ov-np-text">
        <span className="ov-card-title">Ahora suena</span>
        <strong title={current.title}>{current.title}</strong>
        {current.addedBy && <small>Puesta por {current.addedBy}</small>}
        {playlist?.next && <small className="ov-np-next" title={playlist.next.title}>Después: {playlist.next.title}</small>}
      </div>
    </section>
  );
}
