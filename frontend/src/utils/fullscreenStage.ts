export const LOCAL_NATIVE_STREAM_KEY = 'local-native';
export const FULLSCREEN_SIDE_STRIP_MIN_WIDTH = 900;
export const FULLSCREEN_DEFAULT_PANEL_MIN_WIDTH = 900;
export const FULLSCREEN_DEFAULT_PANEL_MIN_HEIGHT = 600;

/**
 * Decide si la tira de participantes debe mostrarse abierta por defecto
 * al entrar en pantalla completa según las dimensiones de la ventana.
 */
export function shouldShowParticipantsPanelByDefault(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  return (
    width >= FULLSCREEN_DEFAULT_PANEL_MIN_WIDTH &&
    height >= FULLSCREEN_DEFAULT_PANEL_MIN_HEIGHT
  );
}

/**
 * Decide si la tira de participantes en pantalla completa se coloca a la derecha
 * (`is-side`, contenedores anchos >= 900 px) o abajo (`is-bottom`, estrechos).
 */
export function isFullscreenSideStrip(containerWidth: number): boolean {
  if (!Number.isFinite(containerWidth)) return false;
  return containerWidth >= FULLSCREEN_SIDE_STRIP_MIN_WIDTH;
}

/**
 * Comprueba si un objetivo de evento de teclado es un control editable
 * (input, textarea, select o elemento contenteditable).
 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };
  if (typeof el.tagName === 'string') {
    const tag = el.tagName.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return true;
    }
  }
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr !== null && attr.toLowerCase() !== 'false') {
      return true;
    }
  }
  if (typeof el.closest === 'function') {
    const editableAncestor = el.closest('[contenteditable]');
    if (
      editableAncestor &&
      editableAncestor.getAttribute('contenteditable')?.toLowerCase() !== 'false'
    ) {
      return true;
    }
  }
  return false;
}

export interface ShortcutKeyboardEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  target: EventTarget | null;
}

/**
 * Comprueba si un evento keydown corresponde al atajo `P` para alternar
 * la tira de participantes en pantalla completa.
 */
export function isParticipantsToggleShortcut(
  event: ShortcutKeyboardEventLike,
  activeElement?: Element | null,
): boolean {
  if (event.repeat) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key.toLowerCase() !== 'p') return false;
  if (isEditableKeyboardTarget(event.target)) return false;
  const isGlobalTarget =
    event.target == null ||
    (typeof window !== 'undefined' && event.target === window) ||
    (typeof document !== 'undefined' &&
      (event.target === document || event.target === document.body));
  if (isGlobalTarget && activeElement && isEditableKeyboardTarget(activeElement)) {
    return false;
  }
  return true;
}

type FullscreenCapableElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

type FullscreenCapableDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

export function getFullscreenElement(doc: Document = document): Element | null {
  const fsDoc = doc as FullscreenCapableDocument;
  return fsDoc.fullscreenElement ?? fsDoc.webkitFullscreenElement ?? null;
}

export function canRequestFullscreen(el: HTMLElement | null): boolean {
  if (!el) return false;
  const fsEl = el as FullscreenCapableElement;
  return (
    typeof fsEl.requestFullscreen === 'function' ||
    typeof fsEl.webkitRequestFullscreen === 'function'
  );
}

export interface RequestFullscreenResult {
  started: boolean;
  promise?: Promise<void>;
}

/**
 * Solicita pantalla completa sobre `el` usando la API estándar o el respaldo `webkitRequestFullscreen`.
 * Si el entorno no la soporta, no lanza errores y devuelve `{ started: false }`.
 */
export function requestElementFullscreen(el: HTMLElement | null): RequestFullscreenResult {
  if (!el) return { started: false };
  const fsEl = el as FullscreenCapableElement;
  try {
    if (typeof fsEl.requestFullscreen === 'function') {
      const result = fsEl.requestFullscreen();
      return {
        started: true,
        promise: result && typeof result.then === 'function' ? result : undefined,
      };
    }
    if (typeof fsEl.webkitRequestFullscreen === 'function') {
      const result = fsEl.webkitRequestFullscreen();
      return {
        started: true,
        promise: result && typeof result.then === 'function' ? result : undefined,
      };
    }
  } catch {
    return { started: false };
  }
  return { started: false };
}

/**
 * Sale de pantalla completa de forma segura (estándar o `webkitExitFullscreen`).
 */
export function exitDocumentFullscreen(doc: Document = document): void {
  const fsDoc = doc as FullscreenCapableDocument;
  try {
    if (typeof fsDoc.exitFullscreen === 'function') {
      const result = fsDoc.exitFullscreen();
      if (result && typeof result.catch === 'function') {
        void result.catch(() => undefined);
      }
      return;
    }
    if (typeof fsDoc.webkitExitFullscreen === 'function') {
      const result = fsDoc.webkitExitFullscreen();
      if (result && typeof result.catch === 'function') {
        void result.catch(() => undefined);
      }
    }
  } catch {
    // Ignorar si el documento no estaba en pantalla completa.
  }
}

/**
 * Silencio automático en pantalla completa: solo se silencia el audio de las OTRAS
 * transmisiones (pistas de audio de pantalla compartida de otra identidad). Las voces de la
 * llamada nunca se tocan, ni el volumen/silencio que fijó el usuario.
 */
export function isStreamAutoMuted(
  source: string,
  participantIdentity: string,
  fullscreenIdentity: string | null,
): boolean {
  if (fullscreenIdentity === null) return false;
  if (source !== 'screen_share_audio') return false;
  return participantIdentity !== fullscreenIdentity;
}
