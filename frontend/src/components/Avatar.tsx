import { useEffect, useState, type CSSProperties } from 'react';

interface AvatarProps {
  /** Image URL (or data URI). Falls back to the initial when missing or broken. */
  src?: string | null;
  /** Display name, used for the initial, the identity colour and the accessible label. */
  name: string;
  /** Extra size classes: `xs`, `small`, `avatar-lg`, `participant-tile-avatar`. */
  className?: string;
}

/** Number of identity colours defined in styles/tokens.css (`--mx-id-1` … `--mx-id-6`). */
const IDENTITY_COLORS = 6;

export function avatarInitial(name: string): string {
  return (name.trim().slice(0, 1) || '?').toUpperCase();
}

/** Stable identity colour (1-based) for a name, so the same person always gets the same disk. */
export function avatarColorIndex(name: string): number {
  let hash = 0;
  for (const ch of name.trim().toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  return (hash % IDENTITY_COLORS) + 1;
}

/**
 * Mixtape avatar: a "floppy disk" in the person's identity colour (cut corner and shutter),
 * with their picture — or their initial — inside an inner frame.
 */
export function Avatar({ src, name, className = '' }: AvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const showImage = Boolean(src) && !failed;
  const classes = `avatar-circle avatar-floppy ${className}`.trim();
  const style = { '--av-c': `var(--mx-id-${avatarColorIndex(name)})` } as CSSProperties;

  return (
    <span
      className={classes}
      style={style}
      role={showImage ? undefined : 'img'}
      aria-label={showImage ? undefined : name}
    >
      <span className="avatar-frame">
        {showImage ? (
          <img
            src={src!}
            alt={name}
            className="avatar-img"
            loading="lazy"
            onError={() => setFailed(true)}
          />
        ) : (
          <span className="avatar-initial" aria-hidden="true">
            {avatarInitial(name)}
          </span>
        )}
      </span>
    </span>
  );
}
