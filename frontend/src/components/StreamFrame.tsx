import {
  forwardRef,
  useEffect,
  useState,
  type AriaRole,
  type FocusEvent,
  type ReactNode,
} from 'react';
import {
  DEFAULT_AUTO_HIDE_IDLE_MS,
  DEFAULT_AUTO_HIDE_INITIAL_MS,
  useAutoHideControls,
} from '../utils/useAutoHideControls.js';

export interface StreamFrameProps {
  /** Contenido multimedia (video, vista previa o tarjeta de estado) dentro de `.stream-media`. */
  children: ReactNode;
  /** Barra inferior de información y controles con auto-ocultado. */
  bar?: ReactNode;
  /** Contenido fijo en la esquina superior izquierda (p. ej. insignia "En directo"), siempre visible. */
  topLeft?: ReactNode;
  /** Contenido superpuesto opcional fuera del recorte `overflow: hidden` (p. ej. reacciones o menús). */
  overlay?: ReactNode;
  /** Mantiene visible la barra mientras sea true (p. ej. cuando hay un selector abierto). */
  hold?: boolean;
  /** Desactiva el auto-ocultado y deja la barra siempre visible. */
  alwaysVisible?: boolean;
  /** Tiempo inicial visible al montar en ms (por defecto 4000). */
  initialMs?: number;
  /** Tiempo de inactividad antes de ocultar en ms (por defecto 2000). */
  idleMs?: number;
  /** Clases CSS adicionales para el contenedor raíz `.stream-frame`. */
  className?: string;
  role?: AriaRole;
  ariaLabel?: string;
  /** Notifica cuando cambia la visibilidad de la barra de controles. */
  onControlsVisibilityChange?: (visible: boolean) => void;
}

/**
 * Envuelve una transmisión con un contenedor `position: relative`, el área `.stream-media`
 * recortada con `overflow: hidden` y una barra inferior auto-ocultable accesible por teclado.
 */
export const StreamFrame = forwardRef<HTMLDivElement, StreamFrameProps>(function StreamFrame(
  {
    children,
    bar,
    topLeft,
    overlay,
    hold: externalHold = false,
    alwaysVisible = false,
    initialMs = DEFAULT_AUTO_HIDE_INITIAL_MS,
    idleMs = DEFAULT_AUTO_HIDE_IDLE_MS,
    className = '',
    role,
    ariaLabel,
    onControlsVisibilityChange,
  },
  ref,
) {
  const [barHovered, setBarHovered] = useState(false);
  const [barFocused, setBarFocused] = useState(false);
  const hasBar = bar !== undefined && bar !== null && bar !== false;
  const autoHideDisabled = alwaysVisible || !hasBar;

  const { visible, handlers, hold } = useAutoHideControls({
    initialMs,
    idleMs,
    disabled: autoHideDisabled,
  });

  useEffect(() => {
    if (autoHideDisabled) {
      setBarHovered(false);
      setBarFocused(false);
    }
  }, [autoHideDisabled]);

  const isHeld = Boolean(externalHold || barHovered || barFocused);

  useEffect(() => {
    hold(isHeld);
  }, [hold, isHeld]);

  useEffect(() => {
    onControlsVisibilityChange?.(visible);
  }, [onControlsVisibilityChange, visible]);

  const handleBarBlur = (e: FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) {
      return;
    }
    setBarFocused(false);
  };

  const barHidden = !visible;

  return (
    <div
      ref={ref}
      className={`stream-frame ${visible ? 'controls-visible' : 'controls-hidden'} ${className}`.trim()}
      role={role}
      aria-label={ariaLabel}
      data-controls-visible={visible ? 'true' : 'false'}
      {...handlers}
    >
      <div className="stream-media">{children}</div>

      {topLeft && <div className="stream-top-left">{topLeft}</div>}

      {overlay}

      {hasBar && (
        <div
          className={`stream-bar${barHidden ? ' is-hidden' : ''}`}
          aria-hidden={barHidden ? true : undefined}
          onPointerEnter={() => setBarHovered(true)}
          onPointerLeave={() => setBarHovered(false)}
          onMouseEnter={() => setBarHovered(true)}
          onMouseLeave={() => setBarHovered(false)}
          onFocus={() => setBarFocused(true)}
          onBlur={handleBarBlur}
        >
          {bar}
        </div>
      )}
    </div>
  );
});
