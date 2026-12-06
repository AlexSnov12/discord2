import { useEffect, useState } from 'react';

interface AvatarProps {
  /** Image URL (or data URI). Falls back to the initial when missing or broken. */
  src?: string | null;
  /** Display name, used for the initial and the accessible label. */
  name: string;
  /** Extra size classes: `small`, `avatar-lg`. */
  className?: string;
}

export function avatarInitial(name: string): string {
  return (name.trim().slice(0, 1) || '?').toUpperCase();
}

/** Round avatar with the user's picture, or their initial if absent / failing to load. */
export function Avatar({ src, name, className = '' }: AvatarProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const classes = `avatar-circle ${className}`.trim();
  if (src && !failed) {
    return (
      <img
        src={src}
        alt={name}
        className={`${classes} avatar-img`}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <div className={classes} aria-label={name}>
      {avatarInitial(name)}
    </div>
  );
}
