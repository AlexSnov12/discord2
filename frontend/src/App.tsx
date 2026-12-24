import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { Menu, PhoneCall, X } from 'lucide-react';
import { AuthGate } from './components/AuthGate.js';
import { ChannelSidebar } from './components/ChannelSidebar.js';
import { MembersPanel } from './components/MembersPanel.js';
import { TextChat } from './components/TextChat.js';
import { NsfwGate } from './components/NsfwGate.js';
import { IncomingCallBanner } from './components/IncomingCallBanner.js';
import { preloadStickers, resetStickerPacksCache } from './components/StickerPicker.js';
import { StickerReactionLayer } from './components/StickerReactionLayer.js';
import { CINEMA_STREAM_ID, NEKO_STREAM_ID, PLAYLIST_STREAM_ID, SHARED_REACTION_SPACES } from './utils/streamId.js';
import { useRoomStore } from './state/useRoomStore.js';
import {
  loadAudioSettings,
  saveAudioSettings,
  type AudioSettings,
} from './utils/audioSettings.js';
import { nativeBridge } from './utils/nativeBridge.js';
import { WhiteboardView } from './whiteboard/WhiteboardView.js';
import { StickerStudio } from './components/StickerStudio.js';
import { EmptyState } from './components/ui/EmptyState.js';
import { PanelErrorBoundary } from './components/ui/PanelErrorBoundary.js';
import { brandName, brandNameSize, useBrand } from './utils/brand.js';
import { useOverlayAppFeed } from './overlay/useOverlayAppFeed.js';
import type { ChatMessage, PresenceUser, User } from './types/discord.js';
import { useStableBy } from './state/externalStore.js';
import { deferPanel } from './components/ui/deferPanel.js';
import { setStaleReloadBlocked } from './utils/staleBuild.js';
import { setDesktopBadge } from './utils/desktopShell.js';
import { useAndroidNotices } from './utils/androidShell.js';

// Each view has its own boundary. VoiceStage and PlaylistPanel keep their stable
// tree positions below while navigating between views, including while playing in the dock.
const VoiceStage = deferPanel<ComponentProps<typeof import('./components/VoiceStage.js').VoiceStage>>(
  () => import('./components/VoiceStage.js').then((m) => ({ default: m.VoiceStage })),
  'la sala de voz', { compact: (props) => props.compact, close: (props) => props.onLeave() },
);
const PlaylistPanel = deferPanel<ComponentProps<typeof import('./components/PlaylistPanel.js').PlaylistPanel>>(
  () => import('./components/PlaylistPanel.js').then((m) => ({ default: m.PlaylistPanel })),
  'la playlist', { compact: (props) => props.background },
);
const NekoPanel = deferPanel<NonNullable<ComponentProps<typeof import('./components/NekoPanel.js').NekoPanel>>>(
  () => import('./components/NekoPanel.js').then((m) => ({ default: m.NekoPanel })), 'el navegador compartido',
);
const JellyfinPanel = deferPanel<ComponentProps<typeof import('./components/JellyfinPanel.js').JellyfinPanel>>(
  () => import('./components/JellyfinPanel.js').then((m) => ({ default: m.JellyfinPanel })), 'el cine',
);
const ProfileSettingsModal = deferPanel<ComponentProps<typeof import('./components/ProfileSettingsModal.js').ProfileSettingsModal>>(
  () => import('./components/ProfileSettingsModal.js').then((m) => ({ default: m.ProfileSettingsModal })),
  'la configuración', { modal: true, close: (props) => props.onClose() },
);

// Fallbacks with a stable identity: a new `[]` on every render would defeat the panels' memo.
const NO_MESSAGES: ChatMessage[] = [];

/*
 * Presence arrives as a whole new list on every change (someone joins a call, starts listening…).
 * Each panel gets a list that keeps its identity until the fields *that panel shows* change, so
 * the memo skips the repaint. If a panel starts using another presence field, add it to its key.
 */
const json = (value: unknown) => JSON.stringify(value);
/** MembersPanel: who is online, with name, avatar and role. */
const membersKey = (list: PresenceUser[]) => json(list.map((u) => [u.userId, u.username, u.avatarUrl, u.role]));
/** TextChat: names for @mentions and the online count. */
const chatPresenceKey = (list: PresenceUser[]) => json(list.map((u) => u.username));
/** ChannelSidebar: the chips of who is in each voice room. */
const sidebarPresenceKey = (list: PresenceUser[]) =>
  json(list.filter((u) => u.voiceChannelId != null).map((u) => [u.voiceChannelId, u.username, u.avatarUrl]));
/** VoiceStage: avatars by user id for the tiles. */
const voicePresenceKey = (list: PresenceUser[]) => json(list.map((u) => [u.userId, u.avatarUrl]));
/** PlaylistPanel: «Escuchando · N». */
const listenersKey = (list: PresenceUser[]) => json(list.map((u) => [u.userId, u.username, u.avatarUrl]));

export function App() {
  const store = useRoomStore();
  const brand = useBrand();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(() => loadAudioSettings());
  const activeVoiceChannelIdRef = useRef<number | null>(store.activeVoiceChannelId);
  activeVoiceChannelIdRef.current = store.activeVoiceChannelId;
  const [voiceDeafened, setVoiceDeafened] = useState(false);
  const playlistShown = store.activeView === 'playlist';
  // Narrow windows: the sidebar becomes a drawer. Close it whenever the user navigates.
  const [navOpen, setNavOpen] = useState(false);
  // Móvil: la barra de la playlist en segundo plano vive en el cajón, encima de la tarjeta del usuario.
  const [playlistDock, setPlaylistDock] = useState<HTMLDivElement | null>(null);
  const closeNav = useCallback(() => setNavOpen(false), []);
  useEffect(() => {
    setNavOpen(false);
  }, [store.activeView, store.activeChannelId, store.activeVoiceChannelId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const connected = await nativeBridge.connect();
      if (cancelled || !connected || activeVoiceChannelIdRef.current !== null) return;
      try {
        const status = await nativeBridge.getStatus();
        if (!cancelled && status.connected && activeVoiceChannelIdRef.current === null) {
          await nativeBridge.leaveRoom();
        }
      } catch {
        // Best-effort cleanup of any orphaned native room after a hard reload.
      }
    })();

    const handleBeforeUnload = () => {
      if (activeVoiceChannelIdRef.current !== null || nativeBridge.isConnected()) {
        void nativeBridge.leaveRoom().catch(() => undefined);
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, []);

  // Warm the sticker picker once per signed-in user so it opens instantly.
  const signedInUserId = store.user?.id ?? null;
  useEffect(() => {
    if (signedInUserId === null) return;
    resetStickerPacksCache();
    preloadStickers();
  }, [signedInUserId]);

  // Text channel on screen (same fallback as activeTextChannel below), for unread counts.
  const shownTextChannelId =
    store.channels.find((c) => c.id === store.activeChannelId && c.type === 'text')?.id ??
    store.channels.find((c) => c.type === 'text')?.id ??
    null;
  // A NSFW channel behind its warning is not "being read": its unread count stays.
  const shownTextChannelGated =
    shownTextChannelId !== null &&
    store.channels.some((c) => c.id === shownTextChannelId && c.nsfw) &&
    !store.nsfwAccepted.has(shownTextChannelId);
  const viewingTextChannelId =
    store.user && store.activeView === 'chat' && !shownTextChannelGated ? shownTextChannelId : null;
  const { setViewingTextChannel } = store;
  useEffect(() => {
    setViewingTextChannel(viewingTextChannelId);
  }, [viewingTextChannelId, setViewingTextChannel]);

  // Android: tocar un aviso abre su canal («Unirme» entra en la sala) y leer un canal borra sus avisos.
  useAndroidNotices({
    open: ({ channelId, join }) => {
      const channel = store.channels.find((c) => c.id === channelId);
      if (!channel) return false;
      if (channel.type === 'text') store.selectTextChannel(channelId);
      else if (join && store.activeVoiceChannelId !== channelId) store.joinVoiceChannel(channelId);
      return true;
    },
    retryKey: store.channels,
    viewingTextChannelId,
  });

  // Desktop overlay: playlist toast and stickers sent to my own screen share.
  useOverlayAppFeed({
    userId: signedInUserId,
    playlist: store.playlist,
    subscribeStickerReactions: store.subscribeStickerReactions,
  });

  const totalUnread = Object.values(store.unreadByChannel).reduce((a, b) => a + b, 0);
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\) /, '');
    document.title = totalUnread > 0 ? `(${totalUnread > 99 ? '99+' : totalUnread}) ${base}` : base;
    // Desktop app: the same count on the taskbar / dock icon (no-op elsewhere).
    setDesktopBadge(totalUnread);
  }, [totalUnread]);

  const activeTextChannel =
    store.channels.find((c) => c.id === store.activeChannelId && c.type === 'text') ??
    store.channels.find((c) => c.type === 'text') ??
    null;

  const activeVoiceChannel =
    store.activeVoiceChannelId !== null
      ? store.channels.find((c) => c.id === store.activeVoiceChannelId) ?? null
      : null;

  const activeMessages = activeTextChannel
    ? store.messagesByChannel[activeTextChannel.id] ?? NO_MESSAGES
    : NO_MESSAGES;
  const activeTextId = activeTextChannel?.id ?? null;
  const activeVoiceId = activeVoiceChannel?.id ?? null;
  // Una versión nueva desplegada no recarga la página en mitad de una llamada: espera a que se cuelgue.
  const inVoiceCall = store.activeVoiceChannelId !== null;
  useEffect(() => {
    setStaleReloadBlocked(inVoiceCall);
  }, [inVoiceCall]);

  // Stable props for the memoized panels (they must not change on unrelated WS events).
  const {
    markChannelRead,
    loadOlderMessages,
    sendTyping,
    setActiveView,
    ringAllInVoice,
    sendStickerReaction,
    subscribeStickerReactions,
    logout,
    logoutPending,
    updateProfile,
  } = store;
  const currentUser = store.user as User;
  const soundsEnabled = !voiceDeafened;
  const markActiveChannelRead = useCallback((messageId: number) => {
    if (activeTextId !== null) markChannelRead(activeTextId, messageId);
  }, [activeTextId, markChannelRead]);
  const loadOlderActive = useCallback(
    (before?: number) => (activeTextId !== null ? loadOlderMessages(activeTextId, before) : Promise.resolve([])),
    [activeTextId, loadOlderMessages],
  );
  const typingActive = useCallback(() => {
    if (activeTextId !== null) sendTyping(activeTextId);
  }, [activeTextId, sendTyping]);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const saveAudio = useCallback((next: AudioSettings) => {
    setAudioSettings(next);
    saveAudioSettings(next);
  }, []);
  const handleLogout = useCallback(() => {
    if (!logoutPending) void logout();
  }, [logoutPending, logout]);
  const openPlaylist = useCallback(() => setActiveView('playlist'), [setActiveView]);
  const expandVoice = useCallback(() => setActiveView('voice'), [setActiveView]);
  const ringAll = useCallback(() => {
    if (activeVoiceId !== null) ringAllInVoice(activeVoiceId);
  }, [activeVoiceId, ringAllInVoice]);
  const playlistListeners = useStableBy(
    useMemo(() => store.onlineUsers.filter((u) => u.playlistListening), [store.onlineUsers]),
    listenersKey,
  );
  const membersPresence = useStableBy(store.onlineUsers, membersKey);
  const chatPresence = useStableBy(store.onlineUsers, chatPresenceKey);
  const sidebarPresence = useStableBy(store.onlineUsers, sidebarPresenceKey);
  const voicePresence = useStableBy(store.onlineUsers, voicePresenceKey);
  const cooldownUntil = store.stickerCooldownUntil;
  const reactionsFor = useCallback(
    (streamId: string) => ({
      user: currentUser,
      cooldownUntil,
      onReact: (stickerId: string) => sendStickerReaction(stickerId, streamId),
    }),
    [currentUser, cooldownUntil, sendStickerReaction],
  );
  const playlistReactions = useMemo(() => reactionsFor(PLAYLIST_STREAM_ID), [reactionsFor]);
  const nekoReactions = useMemo(() => reactionsFor(NEKO_STREAM_ID), [reactionsFor]);
  const cinemaReactions = useMemo(() => reactionsFor(CINEMA_STREAM_ID), [reactionsFor]);
  const reactionLayerFor = useCallback(
    (streamId: string) => (
      <StickerReactionLayer
        subscribe={subscribeStickerReactions}
        soundsEnabled={soundsEnabled}
        accept={(r) => r.streamId === streamId}
        scatter
      />
    ),
    [subscribeStickerReactions, soundsEnabled],
  );
  const playlistReactionLayer = useMemo(
    () => (playlistShown ? reactionLayerFor(PLAYLIST_STREAM_ID) : undefined),
    [playlistShown, reactionLayerFor],
  );
  const nekoReactionLayer = useMemo(() => reactionLayerFor(NEKO_STREAM_ID), [reactionLayerFor]);
  const cinemaReactionLayer = useMemo(() => reactionLayerFor(CINEMA_STREAM_ID), [reactionLayerFor]);
  const dockTargetStreamId = playlistShown
    ? PLAYLIST_STREAM_ID
    : store.nekoEnabled && store.activeView === 'neko'
      ? NEKO_STREAM_ID
      : store.activeView === 'jellyfin'
        ? CINEMA_STREAM_ID
        : null;
  const voiceStickers = useMemo(
    () => ({
      user: currentUser,
      subscribe: subscribeStickerReactions,
      onReact: sendStickerReaction,
      cooldownUntil,
      dockTargetStreamId,
      // Playlist, Neko and cinema reactions belong to their own tab, never to the call.
      shownElsewhere: SHARED_REACTION_SPACES,
      onDeafenedChange: setVoiceDeafened,
    }),
    [currentUser, subscribeStickerReactions, sendStickerReaction, cooldownUntil, dockTargetStreamId],
  );

  if (store.authChecking) {
    return (
      <div className="auth-backdrop">
        <div className="loading-card">Comprobando sesión...</div>
      </div>
    );
  }

  if (!store.user) {
    return (
      <AuthGate
        onLogin={store.login}
        onRegister={store.register}
        error={store.authError}
        loading={store.authSubmitting}
      />
    );
  }

  return (
    <div className={`app-shell${navOpen ? ' nav-open' : ''}`}>
      <button
        type="button"
        className="sidebar-backdrop"
        aria-label="Cerrar menú"
        tabIndex={-1}
        onClick={() => setNavOpen(false)}
      />
      <PanelErrorBoundary
        name="la barra lateral"
        compact
        frame={(content) => (
          <aside className="sidebar" aria-label="Navegación del servidor" role="alert">
            {content}
          </aside>
        )}
      >
        <ChannelSidebar
          user={store.user}
          channels={store.channels}
          activeChannelId={activeTextChannel?.id ?? null}
          unreadByChannel={store.unreadByChannel}
          activeVoiceChannelId={store.activeVoiceChannelId}
          activeView={store.activeView}
          wsStatus={store.wsStatus}
          onlineUsers={sidebarPresence}
          playlistPlaying={store.playlist.isPlaying}
          playlistCount={store.playlist.queue.length}
          nekoEnabled={store.nekoEnabled}
          jellyfinPlaying={store.jellyfin.item !== null && store.jellyfin.isPlaying}
          onSelectTextChannel={store.selectTextChannel}
          onJoinVoiceChannel={store.joinVoiceChannel}
          onLeaveVoiceChannel={store.leaveVoiceChannel}
          onSelectView={store.setActiveView}
          onCreateChannel={store.createChannel}
          onSetChannelNsfw={store.setChannelNsfw}
          onDeleteChannel={store.deleteChannel}
          onOpenSettings={openSettings}
          onLogout={handleLogout}
          playlistDockRef={setPlaylistDock}
        />
      </PanelErrorBoundary>

      <main className="main-stage">
        <div className="mobile-topbar">
          <button
            type="button"
            className="icon-btn"
            aria-label="Abrir menú de canales"
            aria-expanded={navOpen}
            onClick={() => setNavOpen(true)}
          >
            <Menu size={18} />
          </button>
          <span className={`mobile-topbar-title brand-size-${brandNameSize(brand)}`} title={brandName(brand)}>
            {brandName(brand)}
          </span>
          {totalUnread > 0 && (
            <span className="badge badge-unread" aria-label={`${totalUnread} mensajes sin leer`}>
              {totalUnread > 99 ? '99+' : totalUnread}
            </span>
          )}
        </div>
        {store.incomingRing && (
          <IncomingCallBanner
            ring={store.incomingRing}
            onAccept={() => {
              store.joinVoiceChannel(store.incomingRing!.channelId);
              store.dismissIncomingRing();
            }}
            onDismiss={store.dismissIncomingRing}
          />
        )}
        {store.logoutError && (
          <div className="toast-error" role="alert">
            <span>{store.logoutError}</span>
            <span className="toast-actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                disabled={store.logoutPending}
                onClick={() => void store.logout()}
              >
                {store.logoutPending ? 'Cerrando…' : 'Reintentar'}
              </button>
              <button
                type="button"
                className="icon-btn-sm"
                aria-label="Cerrar aviso"
                onClick={store.clearLogoutError}
              >
                <X size={14} />
              </button>
            </span>
          </div>
        )}
        {store.appError && (
          <div className="toast-error" role="alert">
            <span>{store.appError}</span>
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="Cerrar aviso"
              onClick={store.clearAppError}
            >
              <X size={14} />
            </button>
          </div>
        )}

        <div className="stage-body">
          {store.activeView === 'chat' && activeTextChannel && shownTextChannelGated && (
            <NsfwGate
              channel={activeTextChannel}
              ready={store.nsfwAcksLoaded}
              onAccept={() => store.acceptNsfwChannel(activeTextChannel.id)}
              onBack={() => store.leaveNsfwChannel(activeTextChannel.id)}
            />
          )}
          {store.activeView === 'chat' && !shownTextChannelGated && (
            <PanelErrorBoundary name="el chat" resetKey={activeTextChannel?.id ?? null}>
              <TextChat
                channel={activeTextChannel}
                messages={activeMessages}
                onlineUsers={chatPresence}
                wsConnected={store.wsStatus === 'connected'}
                currentUser={store.user}
                onSendMessage={store.sendChatMessage}
                currentUserId={store.user.id}
                isAdmin={store.user.role === 'admin'}
                onDeleteMessage={store.deleteChatMessage}
                onEditMessage={store.editChatMessage}
                onReact={store.reactToMessage}
                onPinMessage={store.pinChatMessage}
                soundsEnabled={soundsEnabled}
                pins={store.pinsByChannel[activeTextChannel?.id ?? -1] ?? NO_MESSAGES}
                lastReadId={store.lastReadByChannel[activeTextChannel?.id ?? -1] ?? null}
                waitForReadState={!store.readStatesLoaded}
                onMarkRead={markActiveChannelRead}
                historyLoaded={store.historyByChannel[activeTextChannel?.id ?? -1]?.loaded ?? false}
                hasMoreHistory={store.historyByChannel[activeTextChannel?.id ?? -1]?.hasMore ?? false}
                onLoadOlder={loadOlderActive}
                onHistoryFollowingLatest={store.setHistoryFollowingLatest}
                typingStore={store.typingStore}
                onTyping={typingActive}
              />
            </PanelErrorBoundary>
          )}

          {/* Posición estable en el árbol: al cambiar de vista el panel (y su reproductor)
              no se remonta mientras el usuario siga unido a la reproducción. */}
          {(store.activeView === 'playlist' || store.playlistJoined) && (
            <PlaylistPanel
              playlist={store.playlist}
              error={store.playlistError}
              clockOffsetMs={store.serverClockOffsetMs}
              isAdmin={store.user.role === 'admin'}
              onAdd={store.addPlaylistItem}
              onAddMany={store.addPlaylistItems}
              onControl={store.controlPlaylist}
              onRemove={store.removePlaylistItem}
              onMove={store.movePlaylistItem}
              onClear={store.clearPlaylist}
              onShuffle={store.shufflePlaylist}
              onEnded={store.notifyTrackEnded}
              joined={store.playlistJoined}
              onJoin={store.joinPlaylist}
              onLeave={store.leavePlaylist}
              background={store.activeView !== 'playlist'}
              onOpen={openPlaylist}
              dockHost={playlistDock}
              onShowVideo={closeNav}
              listeners={playlistListeners}
              reactions={playlistReactions}
              reactionLayer={playlistReactionLayer}
            />
          )}

          {store.nekoEnabled && store.activeView === 'neko' && (
            <NekoPanel reactions={nekoReactions} reactionLayer={nekoReactionLayer} />
          )}

          {store.activeView === 'jellyfin' && (
            <JellyfinPanel
              state={store.jellyfin}
              clockOffsetMs={store.serverClockOffsetMs}
              error={store.jellyfinError}
              onClearError={store.clearJellyfinError}
              onControl={store.controlJellyfin}
              onSend={store.sendJellyfin}
              currentUser={store.user}
              reactions={cinemaReactions}
              reactionLayer={cinemaReactionLayer}
            />
          )}

          {store.activeView === 'whiteboard' && (
            <WhiteboardView
              user={store.user}
              wsStatus={store.wsStatus}
              subscribe={store.subscribeWhiteboard}
              send={store.sendWhiteboard}
            />
          )}

          {store.activeView === 'stickers' && <StickerStudio user={store.user} />}

          {store.activeView === 'voice' && !activeVoiceChannel && (
            <div className="stage-empty">
              <EmptyState
                art="vinyl"
                title="Elige una sala"
                description="Entra en una sala de voz desde la barra lateral para hablar, compartir pantalla y reaccionar."
                actions={
                  <button type="button" className="btn-primary mobile-only" onClick={() => setNavOpen(true)}>
                    <PhoneCall size={15} />
                    Ver salas de voz
                  </button>
                }
              />
            </div>
          )}

          {activeVoiceChannel && (
            <VoiceStage
              channel={activeVoiceChannel}
              compact={store.activeView !== 'voice'}
              audioSettings={audioSettings}
              onExpand={expandVoice}
              onLeave={store.leaveVoiceChannel}
              onRingAll={ringAll}
              onlineUsers={voicePresence}
              stickers={voiceStickers}
            />
          )}
        </div>
      </main>

      {/* Third column of the shell, beside every view (hidden on narrow screens). The chat
          header has its own show/hide button, so the slim rail is only for the other views. */}
      <MembersPanel
        onlineUsers={membersPresence}
        showRail={!(store.activeView === 'chat' && !shownTextChannelGated)}
      />

      {settingsOpen && (
        <ProfileSettingsModal
          user={store.user}
          audioSettings={audioSettings}
          onSaveAudioSettings={saveAudio}
          onSave={updateProfile}
          onClose={closeSettings}
        />
      )}
    </div>
  );
}

export default App;
