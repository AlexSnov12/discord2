import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled):not([hidden]), select:not(:disabled), textarea:not(:disabled), a[href]';

/**
 * Comportamiento de las ventanas modales: el foco entra al abrir y se queda dentro,
 * Esc la cierra y, al cerrarse, el foco vuelve al elemento que la abrió
 * (el que tenía el foco al abrir, o `returnFocusRef` si se indica).
 */
export function useModalDialog(
  open: boolean,
  onClose: () => void,
  returnFocusRef?: RefObject<HTMLElement | null>
) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = useRef<HTMLButtonElement>(null);
  // `onClose` puede cambiar en cada render del padre; no debe reiniciar el efecto ni mover el foco.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const trigger = returnFocusRef?.current ?? (document.activeElement as HTMLElement | null);
    initialFocusRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement as HTMLElement);
      const edge = e.shiftKey ? index <= 0 : index === -1 || index === items.length - 1;
      if (edge) {
        e.preventDefault();
        items[e.shiftKey ? items.length - 1 : 0]!.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      trigger?.focus();
    };
  }, [open, returnFocusRef]);

  return { dialogRef, initialFocusRef };
}
