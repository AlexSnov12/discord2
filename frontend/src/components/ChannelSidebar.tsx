import { Avatar } from './Avatar.js';
import { memo, useState, type FormEvent } from 'react';
import {
  Hash,
  Volume2,
  Plus,
  Trash2,
  ListMusic,
  Globe,
  LogOut,
  PhoneOff,
  PenTool,
  Sticker,
  RefreshCw,
  Settings,
  Clapperboard,
  ShieldAlert,
  ShieldOff,
} from 'lucide-react';
import type { Channel, ChannelType, PresenceUser, User } from '../types/discord.js';
import type { ActiveView, WsStatus } from '../state/useRoomStore.js';
import { nativeBridge } from '../utils/nativeBridge.js';
import { isAndroidShell } from '../utils/androidShell.js';
import { brandNameSize, useBrand } from '../utils/brand.js';
import { BrandTitle } from './ui/BrandTitle.js';

interface ChannelSidebarProps {
  user: User;
  channels: Channel[];
  activeChannelId: number | null;
  /** Unread message count per text channel. */
  unreadByChannel?: Record<number, number>;
  activeVoiceChannelId: number | null;
  activeView: ActiveView;
  wsStatus: WsStatus;
  onlineUsers?: PresenceUser[];
  playlistPlaying: boolean;
  playlistCount: number;
  /** Whether the shared Neko browser activity is enabled on this server (true by default). */
  nekoEnabled?: boolean;
  /** Something is on in the «Cine compartido» (Jellyfin) activity. */
  jellyfinPlaying?: boolean;
  onSelectTextChannel: (channelId: number) => void;
  onJoinVoiceChannel: (channelId: number) => void;
  onLeaveVoiceChannel?: () => void;
  onSelectView: (view: ActiveView) => void;
  onCreateChannel: (name: string, type: ChannelType, nsfw?: boolean) => Promise<void>;
  /** Admin: marks or unmarks an existing text channel as NSFW. */
  onSetChannelNsfw?: (channelId: number, nsfw: boolean) => Promise<void> | void;
  onDeleteChannel: (channelId: number) => Promise<void>;
  onOpenSettings?: () => void;
  onLogout: () => void;
  /**
   * Hueco encima de la tarjeta del usuario donde el móvil monta la barra de la playlist en segundo
   * plano (PlaylistPanel la lleva ahí con un portal). En pantallas anchas queda vacío y oculto.
   */
  playlistDockRef?: (el: HTMLDivElement | null) => void;
}

function ChannelSidebarView({
  user,
  channels,
  activeChannelId,
  unreadByChannel = {},
  activeVoiceChannelId,
  activeView,
  wsStatus,
  onlineUsers = [],
  playlistPlaying,
  playlistCount,
  nekoEnabled = true,
  jellyfinPlaying = false,
  onSelectTextChannel,
  onJoinVoiceChannel,
  onLeaveVoiceChannel,
  onSelectView,
  onCreateChannel,
  onSetChannelNsfw,
  onDeleteChannel,
  onOpenSettings,
  onLogout,
  playlistDockRef,
}: ChannelSidebarProps) {
  // En la app Android no se ofrecen Neko ni el pizarrón: necesitan ratón y teclado (docs/DISENO.md, móvil).
  const touchShell = isAndroidShell();
  const [creatingType, setCreatingType] = useState<ChannelType | null>(null);
  const [newName, setNewName] = useState('');
  const [newNsfw, setNewNsfw] = useState(false);
  const [creatingError, setCreatingError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const brand = useBrand();
  const compactPill = wsStatus === 'connected' && brandNameSize(brand) !== 's';
  const isAdmin = user.role === 'admin';
  const textChannels = channels.filter((c) => c.type === 'text');
  const voiceChannels = channels.filter((c) => c.type === 'voice');

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!creatingType) return;
    const trimmed = newName.trim();
    if (!trimmed) return;

    setBusy(true);
    setCreatingError(null);
    try {
      if (creatingType === 'text' && newNsfw) await onCreateChannel(trimmed, creatingType, true);
      else await onCreateChannel(trimmed, creatingType);
      setNewName('');
      setNewNsfw(false);
      setCreatingType(null);
    } catch (err) {
      setCreatingError(err instanceof Error ? err.message : 'No se pudo crear el canal');
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="sidebar" aria-label="Navegación del servidor">
      <div className="sidebar-header">
        <BrandTitle brand={brand} />
        <span
          className={`ws-pill ws-${wsStatus}${compactPill ? ' ws-pill-compact' : ''}`}
          title={wsStatus === 'connected' ? 'En línea' : `WebSocket: ${wsStatus}`}
        >
          {/* With a long name the «En línea» text is kept for screen readers only (a problem state
              always stays visible). */}
          <span className="ws-pill-text">{wsStatus === 'connected' ? 'En línea' : 'Reconectando'}</span>
        </span>
      </div>

      <div className="sidebar-scroll">
        <div className="sidebar-section">
          <div className="section-label">Actividades compartidas</div>
          <button
            type="button"
            className={`channel-item ${activeView === 'playlist' ? 'active' : ''}`}
            onClick={() => onSelectView('playlist')}
          >
            <ListMusic size={17} />
            <span className="channel-name">Playlist</span>
            {playlistCount > 0 && (
              <span className={`badge ${playlistPlaying ? 'badge-live' : ''}`}>
                {playlistPlaying ? '▶ ' : ''}
                {playlistCount}
              </span>
            )}
          </button>

          {nekoEnabled && !touchShell && (
            <button
              type="button"
              className={`channel-item ${activeView === 'neko' ? 'active' : ''}`}
              onClick={() => onSelectView('neko')}
            >
              <Globe size={17} />
              <span className="channel-name">Navegador (Neko)</span>
            </button>
          )}

          {!touchShell && (
            <button
              type="button"
              className={`channel-item ${activeView === 'whiteboard' ? 'active' : ''}`}
              onClick={() => onSelectView('whiteboard')}
            >
              <PenTool size={17} />
              <span className="channel-name">Pizarrón</span>
            </button>
          )}

          <button
            type="button"
            className={`channel-item ${activeView === 'stickers' ? 'active' : ''}`}
            onClick={() => onSelectView('stickers')}
          >
            <Sticker size={17} />
            <span className="channel-name">Creación de stickers</span>
          </button>

          <button
            type="button"
            className={`channel-item ${activeView === 'jellyfin' ? 'active' : ''}`}
            onClick={() => onSelectView('jellyfin')}
            aria-label={jellyfinPlaying ? 'Cine (Jellyfin), en reproducción' : undefined}
          >
            <Clapperboard size={17} />
            <span className="channel-name">Cine (Jellyfin)</span>
            {jellyfinPlaying && (
              <span className="badge badge-live" aria-hidden="true">
                ▶
              </span>
            )}
          </button>
        </div>

        <div className="sidebar-section">
          <div className="section-header">
            <span className="section-label">Canales de texto</span>
            {isAdmin && (
              <button
                type="button"
                className="icon-btn-sm"
                aria-label="Crear canal de texto"
                title="Crear canal de texto"
                onClick={() => {
                  setCreatingType('text');
                  setNewNsfw(false);
                  setCreatingError(null);
                }}
              >
                <Plus size={15} />
              </button>
            )}
          </div>

          {textChannels.map((ch) => {
            const unread = unreadByChannel[ch.id] ?? 0;
            return (
            <div key={ch.id} className="channel-row">
              <button
                type="button"
                className={`channel-item ${
                  activeView === 'chat' && activeChannelId === ch.id ? 'active' : ''
                }${unread > 0 ? ' has-unread' : ''}`}
                aria-label={
                  ch.nsfw || unread > 0
                    ? `${ch.name}${ch.nsfw ? ', canal NSFW' : ''}${unread > 0 ? `, ${unread} sin leer` : ''}`
                    : undefined
                }
                onClick={() => onSelectTextChannel(ch.id)}
              >
                <Hash size={17} />
                <span className="channel-name">{ch.name}</span>
                {ch.nsfw && (
                  <span className="badge badge-nsfw" aria-hidden="true" title="Contenido para adultos">
                    NSFW
                  </span>
                )}
                {unread > 0 && (
                  <span className="badge badge-unread" aria-hidden="true">
                    {unread > 99 ? '99+' : unread}
                  </span>
                )}
              </button>
              {isAdmin && onSetChannelNsfw && (
                <button
                  type="button"
                  className={`icon-btn-sm${ch.nsfw ? ' active' : ''}`}
                  aria-label={ch.nsfw ? `Quitar la marca NSFW de ${ch.name}` : `Marcar ${ch.name} como NSFW`}
                  title={ch.nsfw ? 'Quitar la marca NSFW' : 'Marcar como NSFW (contenido para adultos)'}
                  onClick={() => void onSetChannelNsfw(ch.id, !ch.nsfw)}
                >
                  {ch.nsfw ? <ShieldOff size={14} /> : <ShieldAlert size={14} />}
                </button>
              )}
              {isAdmin && (
                <button
                  type="button"
                  className="icon-btn-sm danger"
                  aria-label={`Eliminar canal ${ch.name}`}
                  title={`Eliminar canal ${ch.name}`}
                  onClick={() => void onDeleteChannel(ch.id)}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
            );
          })}
        </div>

        <div className="sidebar-section">
          <div className="section-header">
            <span className="section-label">Salas de voz</span>
            {isAdmin && (
              <button
                type="button"
                className="icon-btn-sm"
                aria-label="Crear sala de voz"
                title="Crear sala de voz"
                onClick={() => {
                  setCreatingType('voice');
                  setCreatingError(null);
                }}
              >
                <Plus size={15} />
              </button>
            )}
          </div>

          {voiceChannels.map((ch) => {
            const isConnectedHere = activeVoiceChannelId === ch.id;
            const voicePeers = onlineUsers.filter((u) => u.voiceChannelId === ch.id);

            return (
              <div key={ch.id} className="voice-channel-group">
                <div className="channel-row">
                  <button
                    type="button"
                    className={`channel-item ${
                      isConnectedHere || (activeView === 'voice' && activeVoiceChannelId === ch.id)
                        ? 'active'
                        : ''
                    }`}
                    onClick={() => onJoinVoiceChannel(ch.id)}
                  >
                    <Volume2 size={17} />
                    <span className="channel-name">{ch.name}</span>
                    {isConnectedHere && <span className="badge badge-live">Conectado</span>}
                  </button>
                  {isAdmin && (
                    <button
                      type="button"
                      className="icon-btn-sm danger"
                      aria-label={`Eliminar canal ${ch.name}`}
                      title={`Eliminar canal ${ch.name}`}
                      onClick={() => void onDeleteChannel(ch.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>

                {(voicePeers.length > 0 || isConnectedHere) && (
                  <div className="voice-peer-list">
                    {voicePeers.length > 0 ? (
                      voicePeers.map((peer) => (
                        <div key={`${ch.id}-${peer.username}`} className="voice-peer-chip">
                          <Avatar src={peer.avatarUrl} name={peer.username} className="xs" />
                          <span>{peer.username}</span>
                        </div>
                      ))
                    ) : (
                      <div className="voice-peer-chip">
                        <Avatar src={user.avatarUrl} name={user.displayName || user.username} className="xs" />
                        <span>{user.displayName || user.username}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {creatingType && isAdmin && (
          <form className="create-channel-box" onSubmit={handleCreate}>
            <div className="create-channel-title">
              Nuevo canal ({creatingType === 'text' ? 'Texto' : 'Voz'})
            </div>
            {creatingError && <div className="error-text">{creatingError}</div>}
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={creatingType === 'text' ? 'ej. musica' : 'ej. Cine'}
              disabled={busy}
              autoFocus
            />
            {creatingType === 'text' && (
              <label className="switch-field">
                <input
                  type="checkbox"
                  role="switch"
                  className="ui-switch"
                  checked={newNsfw}
                  onChange={(e) => setNewNsfw(e.target.checked)}
                  disabled={busy}
                />
                <span>NSFW (contenido para adultos)</span>
              </label>
            )}
            <div className="create-channel-actions">
              <button type="submit" className="btn-primary btn-xs" disabled={busy}>
                Crear
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setCreatingType(null)}
              >
                Cancelar
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="sidebar-playlist-dock" ref={playlistDockRef} />

      <div className="user-bar">
        <div
          className="user-identity"
          title={user.displayName ? `${user.displayName} (@${user.username})` : user.username}
        >
          <Avatar src={user.avatarUrl} name={user.displayName || user.username} />
          <div className="user-meta">
            <span className="user-name">{user.displayName || user.username}</span>
            <span className="user-role">
              {user.displayName ? `@${user.username} · ` : ''}
              {user.role === 'admin' ? 'Admin' : 'Miembro'}
            </span>
          </div>
        </div>
        <div className="user-actions">
          {activeVoiceChannelId !== null && onLeaveVoiceChannel && (
            <button
              type="button"
              className="icon-btn-sm danger"
              aria-label="Desconectar de voz"
              title="Desconectar de voz"
              onClick={onLeaveVoiceChannel}
            >
              <PhoneOff size={16} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn-sm"
            aria-label="Recargar aplicación"
            title="Recargar completamente (limpiar caché)"
            onClick={() => {
              const runReload = () => {
                const url = new URL(window.location.href);
                url.searchParams.set('_r', String(Date.now()));
                window.location.replace(url.toString());
              };
              const leaveVoiceBeforeReload = async () => {
                if (activeVoiceChannelId !== null) {
                  onLeaveVoiceChannel?.();
                }
                if (activeVoiceChannelId !== null || nativeBridge.isConnected()) {
                  await Promise.race([
                    nativeBridge.leaveRoom().catch(() => undefined),
                    new Promise<void>((resolve) => setTimeout(resolve, 600)),
                  ]);
                }
              };
              void leaveVoiceBeforeReload().finally(() => {
                if (typeof window !== 'undefined' && 'caches' in window) {
                  void window.caches
                    .keys()
                    .then((keys) => Promise.all(keys.map((k) => window.caches.delete(k))))
                    .catch(() => undefined)
                    .finally(runReload);
                } else {
                  runReload();
                }
              });
            }}
          >
            <RefreshCw size={16} />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              className="icon-btn-sm"
              aria-label="Configuración de perfil"
              title="Configuración de perfil"
              onClick={onOpenSettings}
            >
              <Settings size={16} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn-sm"
            aria-label="Cerrar sesión"
            title="Cerrar sesión"
            onClick={onLogout}
          >
            <LogOut size={16} />
          </button>
        </div>
      </div>
    </aside>
  );
}

/** Memo: la barra lateral solo se repinta cuando cambian sus props (no con cada «escribiendo»). */
export const ChannelSidebar = memo(ChannelSidebarView);
