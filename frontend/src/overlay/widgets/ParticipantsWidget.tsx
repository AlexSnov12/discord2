import { Headphones, MicOff, MonitorUp } from 'lucide-react';
import { Avatar } from '../../components/Avatar.js';
import type { OverlayWidgetProps } from '../registry.js';
import { TOPIC_VOICE, type OverlayVoiceTopic } from '../topics.js';

const MAX_ROWS = 12;

/** Who is in the call, who is talking and who is muted or deafened. */
export function ParticipantsWidget({ feed, editing }: OverlayWidgetProps) {
  const voice = feed.topics[TOPIC_VOICE] as OverlayVoiceTopic | null | undefined;
  if (!voice) {
    return editing ? <div className="ov-card ov-placeholder">Participantes de la llamada</div> : null;
  }
  const rows = voice.participants.slice(0, MAX_ROWS);
  const hidden = voice.participants.length - rows.length;
  return (
    <section className="ov-card ov-participants" aria-label={`Llamada: ${voice.channelName}`}>
      <header className="ov-card-title">{voice.channelName}</header>
      <ul>
        {rows.map((p) => (
          <li key={p.identity} className={p.speaking ? 'is-speaking' : undefined}>
            <Avatar src={p.avatarUrl} name={p.name} className="xs" />
            <span className="ov-name">{p.name}</span>
            <span className="ov-icons">
              {p.sharing && <MonitorUp size={14} aria-label="Transmitiendo" />}
              {p.micMuted && <MicOff size={14} aria-label="Micro silenciado" className="ov-off" />}
              {p.deafened && <Headphones size={14} aria-label="Audio silenciado" className="ov-off" />}
            </span>
          </li>
        ))}
      </ul>
      {hidden > 0 && <small className="ov-more">+{hidden}</small>}
    </section>
  );
}
