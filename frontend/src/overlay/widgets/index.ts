/**
 * Built-in overlay widgets. To add one: write a component that reads `feed.topics[...]` or
 * `feed.onEvent(...)`, publish its data from the main window with `publishOverlayTopic` /
 * `emitOverlayEvent`, and register it here. No desktop rebuild needed (docs/overlay.md).
 */
import { registerOverlayWidget } from '../registry.js';
import { ParticipantsWidget } from './ParticipantsWidget.js';
import { ReactionsWidget } from './ReactionsWidget.js';
import { NowPlayingWidget } from './NowPlayingWidget.js';

let done = false;

export function registerBuiltinOverlayWidgets(): void {
  if (done) return;
  done = true;
  registerOverlayWidget({
    id: 'reactions',
    title: 'Reacciones a tu transmisión',
    description: 'Los stickers que te mandan mientras transmites aparecen también sobre tu juego.',
    defaults: { enabled: true, x: 0.97, y: 0.35, opacity: 1, size: 'm' },
    Component: ReactionsWidget,
  });
  registerOverlayWidget({
    id: 'participants',
    title: 'Participantes de la llamada',
    description: 'Quién está en la llamada, quién habla y quién tiene el micro o el audio silenciado.',
    defaults: { enabled: true, x: 0.01, y: 0.12, opacity: 0.9, size: 'm' },
    Component: ParticipantsWidget,
  });
  registerOverlayWidget({
    id: 'now-playing',
    title: 'Ahora suena',
    description: 'Un aviso breve cuando la playlist cambia de canción.',
    defaults: { enabled: true, x: 0.97, y: 0.94, opacity: 0.95, size: 'm' },
    Component: NowPlayingWidget,
  });
}
