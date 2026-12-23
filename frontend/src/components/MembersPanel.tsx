import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { PanelRightClose, Users } from 'lucide-react';
import { api } from '../api/client.js';
import type { PresenceUser } from '../types/discord.js';
import { setMembersPanelOpen, useMembersPanelOpen } from '../utils/membersPanel.js';
import { useNarrowScreen } from '../utils/useNarrowScreen.js';
import { ClickableAvatar } from './ClickableAvatar.js';

/**
 * Everyone registered, from `GET /api/users`. Asked again when someone online is not in the
 * list yet (a new account), at most once per unknown person.
 */
function useAllUsers(onlineUsers: PresenceUser[]): PresenceUser[] {
  const [users, setUsers] = useState<PresenceUser[]>([]);
  const asked = useRef(new Set<number>());
  const known = useMemo(() => new Set(users.map((u) => u.userId)), [users]);
  const missing = onlineUsers.filter((u) => u.userId > 0 && !known.has(u.userId) && !asked.current.has(u.userId));
  const missingKey = missing.map((u) => u.userId).join(',');
  const started = useRef(false);

  useEffect(() => {
    if (started.current && missingKey === '') return;
    started.current = true;
    for (const id of missingKey.split(',')) if (id) asked.current.add(Number(id));
    let alive = true;
    api
      .listUsers()
      .then((list) => {
        if (alive) setUsers(list);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [missingKey]);
  return users;
}

function MemberRow({ member, offline = false }: { member: PresenceUser; offline?: boolean }) {
  return (
    <div role="listitem" className={`member-item${offline ? ' offline' : ''}`}>
      <ClickableAvatar src={member.avatarUrl} name={member.username} />
      <span className="member-name">{member.username}</span>
      {member.role === 'admin' && <span className="role-tag">ADMIN</span>}
    </div>
  );
}

/**
 * Members panel beside every view: who is online and, dimmed below, who is not. Shown or hidden
 * from its own buttons (or the chat header); the choice is remembered on this device. While
 * hidden, `showRail` leaves a slim button at the edge to bring it back (the chat view has its
 * own button in the header instead).
 */
function MembersPanelView({ onlineUsers, showRail = true }: { onlineUsers: PresenceUser[]; showRail?: boolean }) {
  const open = useMembersPanelOpen();
  const allUsers = useAllUsers(onlineUsers);
  const onlineIds = useMemo(() => new Set(onlineUsers.map((u) => u.userId)), [onlineUsers]);
  const offline = useMemo(() => allUsers.filter((u) => !onlineIds.has(u.userId)), [allUsers, onlineIds]);
  // Phone: the panel is a sheet over the view (styles/movil.css). Escape, the backdrop and the
  // Android back button (which sends Escape to dialogs) close it.
  const sheet = useNarrowScreen() && open;
  useEffect(() => {
    if (!sheet) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMembersPanelOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sheet]);

  if (!open) {
    if (!showRail) return null;
    return (
      <button
        type="button"
        className="members-rail"
        aria-label={`Mostrar miembros (${onlineUsers.length} conectados)`}
        aria-expanded={false}
        title="Mostrar miembros"
        onClick={() => setMembersPanelOpen(true)}
      >
        <Users size={16} />
        <span>{onlineUsers.length}</span>
      </button>
    );
  }

  const panel = (
    <aside
      className="members-drawer"
      aria-label="Miembros"
      {...(sheet ? { role: 'dialog', 'aria-modal': true } : {})}
    >
      <div className="members-drawer-head">
        <div className="section-label">Conectados — {onlineUsers.length}</div>
        <button
          type="button"
          className="icon-btn-sm"
          aria-label="Ocultar miembros"
          aria-expanded
          title="Ocultar miembros"
          onClick={() => setMembersPanelOpen(false)}
        >
          <PanelRightClose size={14} />
        </button>
      </div>
      <div className="members-list" role="list" aria-label="Conectados">
        {onlineUsers.map((member) => (
          <MemberRow key={`${member.userId}-${member.username}`} member={member} />
        ))}
      </div>
      {offline.length > 0 && (
        <>
          <div className="section-label members-offline-label">Desconectados — {offline.length}</div>
          <div className="members-list" role="list" aria-label="Desconectados">
            {offline.map((member) => (
              <MemberRow key={member.userId} member={member} offline />
            ))}
          </div>
        </>
      )}
    </aside>
  );
  if (!sheet) return panel;
  return (
    <>
      <button type="button" className="members-backdrop" aria-label="Cerrar miembros" onClick={() => setMembersPanelOpen(false)} />
      {panel}
    </>
  );
}

/** Memo: solo se repinta cuando cambia la presencia o el modo del riel. */
export const MembersPanel = memo(MembersPanelView);
