import { useState } from 'react';
import { stickerImageUrl } from '../api/client.js';
import type { ChatMessage, ChatReaction } from '../types/discord.js';

function reactionTitle(reaction: ChatReaction): string {
  const names = reaction.users.map((u) => u.username);
  const who =
    names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
  const what = reaction.stickerId ? 'con un sticker' : `con ${reaction.emoji ?? reaction.key}`;
  return `${who} ${names.length === 1 ? 'reaccionó' : 'reaccionaron'} ${what}`;
}

function ReactionChip({
  reaction,
  mine,
  onToggle,
}: {
  reaction: ChatReaction;
  mine: boolean;
  onToggle: () => void;
}) {
  const [broken, setBroken] = useState(false);
  if (broken) return null; // the sticker was deleted: its reaction vanishes
  return (
    <button
      type="button"
      className={`reaction-chip${mine ? ' mine' : ''}`}
      aria-pressed={mine}
      title={reactionTitle(reaction)}
      aria-label={`${reactionTitle(reaction)} (${reaction.users.length})`}
      onClick={onToggle}
    >
      {reaction.stickerId ? (
        <img src={stickerImageUrl(reaction.stickerId)} alt="Sticker" className="reaction-sticker" onError={() => setBroken(true)} />
      ) : (
        <span className="reaction-emoji">{reaction.emoji ?? reaction.key}</span>
      )}
      <span className="reaction-count">{reaction.users.length}</span>
    </button>
  );
}

/** Reaction chips under a message; clicking one toggles the current user's reaction. */
export function ReactionChips({
  reactions,
  currentUserId,
  onToggle,
}: {
  reactions: ChatReaction[];
  currentUserId?: number;
  onToggle: (reaction: ChatReaction) => void;
}) {
  if (reactions.length === 0) return null;
  return (
    <div className="reaction-row">
      {reactions.map((r) => (
        <ReactionChip
          key={r.key}
          reaction={r}
          mine={currentUserId !== undefined && r.users.some((u) => u.id === currentUserId)}
          onToggle={() => onToggle(r)}
        />
      ))}
    </div>
  );
}

/** Quote shown above a reply; clicking jumps to the original (or says it was deleted). */
export function ReplyQuote({ message, onJump }: { message: ChatMessage; onJump: (id: number) => void }) {
  if (!message.replyToId) return null;
  const reply = message.reply;
  if (!reply) {
    return <div className="message-reply deleted">Mensaje eliminado</div>;
  }
  const snippet = reply.content || (reply.hasAttachment ? 'Archivo adjunto' : '');
  return (
    <button type="button" className="message-reply" onClick={() => onJump(reply.id)} aria-label={`Ir al mensaje de ${reply.username}`}>
      <strong>{reply.username}</strong>
      <span>{snippet}</span>
    </button>
  );
}
