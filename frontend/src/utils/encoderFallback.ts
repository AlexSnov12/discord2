/**
 * Aviso para quien comparte cuando el motor nativo detecta que la gráfica no está
 * codificando (`screen_share_encoder_fallback`): el codificador por hardware cayó a
 * OpenH264 en la CPU y, si `limited`, el motor bajó la transmisión a 720p30 sin la capa
 * intermedia.
 */
export interface EncoderFallbackNotice {
  /** Texto corto de la insignia. */
  label: string;
  /** Explicación completa (atributo `title` y lectores de pantalla). */
  detail: string;
}

export function encoderFallbackNotice(data: unknown): EncoderFallbackNotice | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const limited = d.limited === true;
  const layers = typeof d.layers === 'number' ? d.layers : 0;
  const software = typeof d.software_layers === 'number' ? d.software_layers : 0;
  const share = layers > 1 && software > 0 && software < layers ? ` (${software} de ${layers} capas)` : '';
  return limited
    ? {
        label: 'Tu gráfica no está codificando: calidad reducida para que vaya fluido',
        detail:
          `La codificación pasó a la CPU${share}. Bajamos la transmisión a 720p a 30 fps. ` +
          'Cerrar otros programas que graben o transmitan (OBS, grabación instantánea de la gráfica) ' +
          'y volver a compartir puede devolverla a la gráfica.',
      }
    : {
        label: 'Tu gráfica no está codificando: se usa la CPU',
        detail:
          `La codificación pasó a la CPU${share}. Si la imagen va a tirones, elige una calidad más baja ` +
          'o cierra otros programas que graben o transmitan.',
      };
}
