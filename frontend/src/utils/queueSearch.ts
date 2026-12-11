import { extractYouTubeId } from './playlistSync.js';

/** Minúsculas y sin tildes: «Canción» y «cancion» encuentran lo mismo. */
export function normalizeSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * ¿Coinciden todas las palabras de la búsqueda con alguno de los textos?
 * Así «queen bohemian» encuentra «Queen - Bohemian Rhapsody» aunque vayan en otro orden.
 * `query` ya debe venir normalizada.
 */
export function matchesSearch(query: string, ...texts: Array<string | null | undefined>): boolean {
  if (!query) return true;
  const haystack = normalizeSearch(texts.filter(Boolean).join(' '));
  return query.split(/\s+/).every((word) => haystack.includes(word));
}

/**
 * Carátula de una pista de la cola. La cola solo guarda la URL, pero en los vídeos de YouTube
 * (también las pistas de Spotify, que se resuelven a YouTube) la miniatura sale del id.
 */
export function queueThumbnail(url: string): string | null {
  const id = extractYouTubeId(url);
  return id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : null;
}
