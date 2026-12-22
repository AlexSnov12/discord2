import { useState } from 'react';
import { Avatar } from './Avatar.js';
import { ImageLightbox } from './ImageLightbox.js';

/** Avatar that opens the enlarged view (same lightbox as chat images) when it has a picture. */
export function ClickableAvatar({ src, name }: { src?: string | null; name: string }) {
  const [open, setOpen] = useState(false);
  if (!src) return <Avatar src={src} name={name} className="small" />;
  return (
    <>
      <button type="button" className="avatar-button" aria-label={`Ver foto de perfil de ${name}`} onClick={() => setOpen(true)}>
        <Avatar src={src} name={name} className="small" />
      </button>
      {open && <ImageLightbox src={src} alt={`Foto de perfil de ${name}`} onClose={() => setOpen(false)} />}
    </>
  );
}
