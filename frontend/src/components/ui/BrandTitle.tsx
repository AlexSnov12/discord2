import { brandName, brandNameSize, isLongTagline, type Brand } from '../../utils/brand.js';
import { BrandMark } from './BrandMark.js';

/**
 * Logotipo + «Yo y los X» + subtítulo, como en la cabecera de la sidebar (también la vista
 * previa del panel de admin). Los nombres largos bajan de tamaño, ocupan como mucho dos líneas
 * y luego se recortan con elipsis; el texto entero queda en `title`.
 */
export function BrandTitle({ brand, markSize = 34 }: { brand: Brand; markSize?: number }) {
  const name = brandName(brand);
  return (
    <div className="server-title">
      <BrandMark size={markSize} />
      <div className="server-title-text">
        <span className={`server-name brand-size-${brandNameSize(brand)}`} title={name}>
          {name}
        </span>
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
