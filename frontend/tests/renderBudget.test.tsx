/**
 * Presupuesto de repintados: cuántas veces se vuelven a pintar los paneles grandes ante eventos
 * frecuentes del WebSocket. Si un cambio hace que un aviso de «escribiendo» vuelva a pintar la
 * sala de voz o la playlist, este test falla. Los umbrales son el máximo aceptado por evento.
 *
 * VoiceStage y PlaylistPanel se sustituyen por dobles que solo cuentan (LiveKit y los reproductores
 * no caben en jsdom); su memo vive en deferPanel, que es el real. TextChat, la barra lateral y la
 * lista de miembros son los reales, envueltos con un contador que respeta su memo.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createElement, memo, type ComponentType } from 'react';
import type { Channel, User } from '../src/types/discord.js';

const counts = vi.hoisted(() => ({} as Record<string, number>));

/** Envuelve un componente (memo o no) para contar cuántas veces se ejecuta su render. */
function counted<P extends object>(name: string, Comp: ComponentType<P>): ComponentType<P> {
  const memoType = Symbol.for('react.memo');
  const asMemo = Comp as unknown as { $$typeof?: symbol; type: ComponentType<P>; compare?: (a: P, b: P) => boolean };
  const inner = asMemo.$$typeof === memoType ? asMemo.type : Comp;
  const Counting = (props: P) => {
    counts[name] = (counts[name] ?? 0) + 1;
    return createElement(inner, props);
  };
  return (asMemo.$$typeof === memoType ? memo(Counting, asMemo.compare) : Counting) as ComponentType<P>;
}

vi.mock('../src/state/useRoomStore.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/state/useRoomStore.js')>();
  // App llama a useRoomStore una vez por render: es su contador.
  return {
    ...real,
    useRoomStore: () => {
      counts.App = (counts.App ?? 0) + 1;
      return real.useRoomStore();
    },
  };
});
vi.mock('../src/components/TextChat.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/components/TextChat.js')>();
  return { ...real, TextChat: counted('TextChat', real.TextChat) };
});
vi.mock('../src/components/ChannelSidebar.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/components/ChannelSidebar.js')>();
  return { ...real, ChannelSidebar: counted('ChannelSidebar', real.ChannelSidebar) };
});
vi.mock('../src/components/MembersPanel.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/components/MembersPanel.js')>();
  return { ...real, MembersPanel: counted('MembersPanel', real.MembersPanel) };
});
vi.mock('../src/components/VoiceStage.js', () => ({
  VoiceStage: () => {
    counts.VoiceStage = (counts.VoiceStage ?? 0) + 1;
    return <div data-testid="voice-stub" />;
  },
}));
vi.mock('../src/components/PlaylistPanel.js', () => ({
  PlaylistPanel: (props: { onJoin: () => void }) => {
    counts.PlaylistPanel = (counts.PlaylistPanel ?? 0) + 1;
    return (
      <button type="button" data-testid="playlist-stub" onClick={props.onJoin}>
        unirse
      </button>
    );
  },
}));

const { App } = await import('../src/App.js');
const { api } = await import('../src/api/client.js');

const me: User = { id: 1, username: 'alex', role: 'member' };
const general: Channel = { id: 1, name: 'general', type: 'text', nsfw: false };
const random: Channel = { id: 2, name: 'random', type: 'text', nsfw: false };
const sala: Channel = { id: 3, name: 'sala', type: 'voice', nsfw: false };

class MockWebSocket {
  static OPEN = 1;
  static sockets: MockWebSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason?: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor() {
    MockWebSocket.sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  emit(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const PANELS = ['App', 'VoiceStage', 'PlaylistPanel', 'TextChat', 'ChannelSidebar', 'MembersPanel'] as const;
type Panel = (typeof PANELS)[number];

/**
 * Máximo de renders por evento. «App» puede volver a pintarse (es barato) mientras el estado
 * frecuente siga en useRoomStore; lo caro son VoiceStage, PlaylistPanel y TextChat.
 */
const BUDGET: Record<string, Record<Panel, number>> = {
  // «Escribiendo» vive fuera del estado de React: solo se repinta su línea dentro del chat.
  typing: { App: 0, VoiceStage: 0, PlaylistPanel: 0, TextChat: 0, ChannelSidebar: 0, MembersPanel: 0 },
  // Alguien se conecta (sin entrar a voz): miembros, nombres del chat y avatares de la sala.
  presence: { App: 1, VoiceStage: 1, PlaylistPanel: 0, TextChat: 1, ChannelSidebar: 0, MembersPanel: 1 },
  // Entra a una sala de voz: solo cambian las fichas de la barra lateral.
  presenceVoice: { App: 1, VoiceStage: 0, PlaylistPanel: 0, TextChat: 0, ChannelSidebar: 1, MembersPanel: 0 },
  // Se une a la playlist: solo «Escuchando · N».
  presenceListening: { App: 1, VoiceStage: 0, PlaylistPanel: 1, TextChat: 0, ChannelSidebar: 0, MembersPanel: 0 },
  // El servidor repite la misma presencia: nada.
  presenceSame: { App: 0, VoiceStage: 0, PlaylistPanel: 0, TextChat: 0, ChannelSidebar: 0, MembersPanel: 0 },
  otherChannelMessage: { App: 1, VoiceStage: 0, PlaylistPanel: 0, TextChat: 0, ChannelSidebar: 1, MembersPanel: 0 },
  // Pasa de pausa a reproducción: la barra lateral muestra «sonando».
  playlistState: { App: 1, VoiceStage: 0, PlaylistPanel: 1, TextChat: 0, ChannelSidebar: 1, MembersPanel: 0 },
  // Solo se mueve la posición (seek): la barra lateral no cambia.
  playlistSeek: { App: 1, VoiceStage: 0, PlaylistPanel: 1, TextChat: 0, ChannelSidebar: 0, MembersPanel: 0 },
};

async function mountEverything() {
  MockWebSocket.sockets = [];
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.spyOn(api, 'me').mockResolvedValue(me);
  vi.spyOn(api, 'listChannels').mockResolvedValue([general, random, sala]);
  vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
  vi.spyOn(api, 'getNsfwAcks').mockResolvedValue([]);
  vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
  vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
  vi.spyOn(api, 'listStickers').mockResolvedValue([]);
  vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
  vi.spyOn(api, 'listMyStickers').mockResolvedValue([]);

  render(<App />);
  // Unido a la sala de voz (dock compacto), a la playlist (en segundo plano) y leyendo #general.
  fireEvent.click(await screen.findByRole('button', { name: /sala/i }));
  await screen.findByTestId('voice-stub');
  fireEvent.click(screen.getByRole('button', { name: /^playlist/i }));
  fireEvent.click(await screen.findByTestId('playlist-stub'));
  fireEvent.click(screen.getByRole('button', { name: /general/i }));
  await screen.findByRole('textbox');
  expect(screen.getByTestId('voice-stub')).toBeInTheDocument();
  expect(screen.getByTestId('playlist-stub')).toBeInTheDocument();
  const ws = MockWebSocket.sockets.at(-1)!;
  ws.emit({
    type: 'presence:state',
    users: [{ userId: 1, username: 'alex', voiceChannelId: 3, playlistListening: true }],
  });
  ws.emit({
    type: 'playlist:state',
    state: { queue: [{ id: 'a', url: 'https://example.com/a', title: 'A' }], currentIndex: 0, isPlaying: false, positionSec: 0, updatedAtMs: 1 },
  });
  // Deja asentar cargas y efectos pendientes antes de medir.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return ws;
}

async function measure(trigger: () => void): Promise<Record<Panel, number>> {
  for (const key of Object.keys(counts)) delete counts[key];
  trigger();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  return Object.fromEntries(PANELS.map((p) => [p, counts[p] ?? 0])) as Record<Panel, number>;
}

describe('presupuesto de repintados ante eventos del WebSocket', () => {
  it('cada evento frecuente solo vuelve a pintar los paneles que lo usan', async () => {
    const ws = await mountEverything();
    const results: Record<string, Record<Panel, number>> = {};

    results.typing = await measure(() =>
      ws.emit({ type: 'chat:typing', channelId: 1, userId: 2, username: 'bea' }),
    );
    // Aunque nada se repinte, la línea de «escribiendo» sí se actualiza.
    expect(screen.getByText('bea está escribiendo…')).toBeInTheDocument();
    results.presence = await measure(() =>
      ws.emit({
        type: 'presence:state',
        users: [
          { userId: 1, username: 'alex', voiceChannelId: 3, playlistListening: true },
          { userId: 2, username: 'bea', voiceChannelId: null },
        ],
      }),
    );
    results.presenceVoice = await measure(() =>
      ws.emit({
        type: 'presence:state',
        users: [
          { userId: 1, username: 'alex', voiceChannelId: 3, playlistListening: true },
          { userId: 2, username: 'bea', voiceChannelId: 3 },
        ],
      }),
    );
    results.presenceListening = await measure(() =>
      ws.emit({
        type: 'presence:state',
        users: [
          { userId: 1, username: 'alex', voiceChannelId: 3, playlistListening: true },
          { userId: 2, username: 'bea', voiceChannelId: 3, playlistListening: true },
        ],
      }),
    );
    results.presenceSame = await measure(() =>
      ws.emit({
        type: 'presence:state',
        users: [
          { userId: 1, username: 'alex', voiceChannelId: 3, playlistListening: true },
          { userId: 2, username: 'bea', voiceChannelId: 3, playlistListening: true },
        ],
      }),
    );
    results.otherChannelMessage = await measure(() =>
      ws.emit({ type: 'chat:message', id: 500, channelId: 2, userId: 2, username: 'bea', content: 'hola', createdAt: 1 }),
    );
    results.playlistState = await measure(() =>
      ws.emit({
        type: 'playlist:state',
        state: { queue: [{ id: 'a', url: 'https://example.com/a', title: 'A' }], currentIndex: 0, isPlaying: true, positionSec: 3, updatedAtMs: 2 },
      }),
    );

    results.playlistSeek = await measure(() =>
      ws.emit({
        type: 'playlist:state',
        state: { queue: [{ id: 'a', url: 'https://example.com/a', title: 'A' }], currentIndex: 0, isPlaying: true, positionSec: 40, updatedAtMs: 3 },
      }),
    );

    // RENDER_REPORT=1 npx vitest run tests/renderBudget.test.tsx imprime la tabla.
    const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
    if (env?.RENDER_REPORT) console.table(results);
    for (const [event, budget] of Object.entries(BUDGET)) {
      for (const panel of PANELS) {
        expect(`${event} → ${panel}: ${results[event]![panel]}`).toBe(
          `${event} → ${panel}: ${Math.min(results[event]![panel], budget[panel])}`,
        );
      }
    }
  });
});

describe('filas del chat ante cambios de presencia', () => {
  it('un nombre nuevo en línea solo vuelve a procesar los mensajes con «@»', async () => {
    const markdown = await import('../src/utils/chatMarkdown.js');
    const { TextChat } = await import('../src/components/TextChat.js');
    const parse = vi.spyOn(markdown, 'renderChatText');
    const messages = Array.from({ length: 40 }, (_, i) => ({
      id: i + 1,
      channelId: 1,
      userId: 2,
      username: 'bea',
      content: i === 10 ? 'hola @carla' : `mensaje ${i}`,
      createdAt: 1_700_000_000_000 + i * 60_000,
    }));
    const send = async () => {};
    const chat = (online: string[]) => (
      <TextChat
        channel={general}
        messages={messages}
        onlineUsers={online.map((username, i) => ({ userId: i + 1, username }))}
        wsConnected
        onSendMessage={send}
      />
    );
    const { rerender } = render(chat(['alex']));
    expect(document.querySelector('.md-mention')).toBeNull();
    parse.mockClear();
    rerender(chat(['alex', 'carla']));
    // «@carla» pasa a ser una mención: esa fila se repinta; las otras 39 no.
    expect(parse).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.md-mention')).toHaveTextContent('@carla');
  });
});
