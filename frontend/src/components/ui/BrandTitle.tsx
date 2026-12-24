import { APP_NAME, isLongTagline, type Brand } from '../../utils/brand.js';
import { BrandMark } from './BrandMark.js';

/**
 * Logotipo + «Concord» + subtítulo, como en la cabecera de la sidebar (también la vista previa
 * del panel de admin). El subtítulo largo baja de tamaño y se recorta con elipsis; el texto entero
 * queda en `title`.
 */
export function BrandTitle({ brand, markSize = 34 }: { brand: Brand; markSize?: number }) {
  return (
    <div className="server-title">
      <BrandMark size={markSize} />
      <div className="server-title-text">
        <span className="server-name">{APP_NAME}</span>
        {brand.tagline && (
          <small
            className={`server-subtitle${isLongTagline(brand) ? ' brand-tagline-long' : ''}`}
            title={brand.tagline}
          >
            {brand.tagline}
          </small>
        )}
      </div>
    </div>
  );
}
