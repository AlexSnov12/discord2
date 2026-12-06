import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export const DEFAULT_AUTO_HIDE_INITIAL_MS = 4000;
export const DEFAULT_AUTO_HIDE_IDLE_MS = 2000;

export interface UseAutoHideControlsOptions {
  /** Tiempo inicial en ms antes de ocultar los controles tras montar (por defecto 4000). */
  initialMs?: number;
  /** Tiempo de inactividad en ms tras una interacción antes de ocultar (por defecto 2000). */
  idleMs?: number;
  /** Si es true, desactiva el auto-ocultado y mantiene los controles siempre visibles. */
  disabled?: boolean;
}

export interface AutoHideControlHandlers {
  onPointerMove: () => void;
  onPointerEnter: () => void;
  onPointerDown: () => void;
  onMouseMove: () => void;
  onMouseEnter: () => void;
  onTouchStart: () => void;
  onClick: () => void;
  onFocus: () => void;
}

export interface AutoHideControlsState {
  visible: boolean;
  handlers: AutoHideControlHandlers;
  /** Mantiene visibles los controles mientras `active` sea true; al desactivarlo reanuda el temporizador de inactividad. */
  hold: (active: boolean) => void;
}

/**
 * Gestiona la visibilidad con auto-ocultado de una barra de controles sobre una transmisión:
 * visible durante `initialMs` al montar, reaparece ante movimiento/entrada/toque/foco y vuelve
 * a ocultarse tras `idleMs` sin actividad, salvo mientras `hold(true)` esté activo.
 */
export function useAutoHideControls(
  options: UseAutoHideControlsOptions = {},
): AutoHideControlsState {
  const {
    initialMs = DEFAULT_AUTO_HIDE_INITIAL_MS,
    idleMs = DEFAULT_AUTO_HIDE_IDLE_MS,
    disabled = false,
  } = options;

  const [visible, setVisible] = useState(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heldRef = useRef(false);
  const disabledRef = useRef(disabled);
  const idleMsRef = useRef(idleMs);

  disabledRef.current = disabled;
  idleMsRef.current = idleMs;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(
    (delayMs: number) => {
      clearTimer();
      if (disabledRef.current || heldRef.current) return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!disabledRef.current && !heldRef.current) {
          setVisible(false);
        }
      }, Math.max(0, delayMs));
    },
    [clearTimer],
  );

  useEffect(() => {
    if (disabled) {
      clearTimer();
      setVisible(true);
      return;
    }
    setVisible(true);
    scheduleHide(initialMs);
    return () => clearTimer();
  }, [disabled, initialMs, clearTimer, scheduleHide]);

  const reveal = useCallback(() => {
    setVisible(true);
    scheduleHide(idleMsRef.current);
  }, [scheduleHide]);

  const hold = useCallback(
    (active: boolean) => {
      if (heldRef.current === active) return;
      heldRef.current = active;
      if (active) {
        clearTimer();
        setVisible(true);
      } else {
        scheduleHide(idleMsRef.current);
      }
    },
    [clearTimer, scheduleHide],
  );

  const handlers = useMemo<AutoHideControlHandlers>(
    () => ({
      onPointerMove: reveal,
      onPointerEnter: reveal,
      onPointerDown: reveal,
      onMouseMove: reveal,
      onMouseEnter: reveal,
      onTouchStart: reveal,
      onClick: reveal,
      onFocus: reveal,
    }),
    [reveal],
  );

  return { visible, handlers, hold };
}
