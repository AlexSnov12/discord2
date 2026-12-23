/**
 * Marca `<html class="keyboard-open">` mientras el teclado en pantalla está abierto, para que el CSS
 * del móvil (styles/movil.css) deje ese sitio a los mensajes. El foco no sirve de señal: en Android,
 * al cerrar el teclado con Atrás el campo sigue enfocado. Lo que sí cambia es la altura de la vista:
 * el teclado la encoge sin cambiar el ancho.
 */

export const KEYBOARD_OPEN_CLASS = 'keyboard-open';

/** Lo mínimo que tiene que encoger la vista para que sea el teclado y no, p. ej., la barra de la URL. */
export const KEYBOARD_MIN_SHRINK_PX = 150;

/** ¿Está abierto el teclado? `fullHeight` es la mayor altura vista con este mismo ancho. */
export function keyboardLooksOpen(fullHeight: number, height: number): boolean {
  return fullHeight - height > KEYBOARD_MIN_SHRINK_PX;
}

/**
 * Empieza a vigilar la altura de la vista (una vez, al arrancar). Solo en pantallas táctiles: en el
 * escritorio, encoger la ventana a mano no debe tomarse por un teclado. Sin `visualViewport` no hace nada.
 */
export function installKeyboardWatcher(win: Window = window): void {
  const vv = win.visualViewport;
  if (!vv || !win.matchMedia?.('(pointer: coarse)').matches) return;
  let width = vv.width;
  let fullHeight = vv.height;
  const update = () => {
    if (Math.abs(vv.width - width) > 1) {
      // Giro o ventana redimensionada: la altura completa se vuelve a medir.
      width = vv.width;
      fullHeight = vv.height;
    }
    fullHeight = Math.max(fullHeight, vv.height);
    win.document.documentElement.classList.toggle(KEYBOARD_OPEN_CLASS, keyboardLooksOpen(fullHeight, vv.height));
  };
  vv.addEventListener('resize', update);
  update();
}
