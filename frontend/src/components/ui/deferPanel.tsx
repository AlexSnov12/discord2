import { Component, Suspense, lazy, memo, useState, type PropsWithRef, type ReactElement, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { EmptyState } from './EmptyState.js';
import { useModalDialog } from '../../utils/useModalDialog.js';

/** Fallo al descargar el módulo del panel; solo este error muestra «No se pudo cargar». */
class PanelLoadError extends Error {}

class PanelLoadBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    // Un fallo del propio panel (no de su carga) sigue subiendo al límite de error de la app.
    if (!(error instanceof PanelLoadError)) throw error;
    return this.props.fallback;
  }
}

function ModalPlaceholder({ name, onClose, children }: { name: string; onClose: () => void; children: ReactNode }) {
  const { dialogRef, initialFocusRef } = useModalDialog(true, onClose);
  return (
    <div className="modal-backdrop" role="dialog" aria-label={name} aria-modal="true">
      <div className="modal-card" ref={dialogRef}>
        <header className="modal-header">
          <h3>Configuración</h3>
          <button ref={initialFocusRef} type="button" className="icon-btn-sm" aria-label="Cerrar" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

/** Independent loading/error boundary: opening a panel never suspends another mounted panel. */
export function deferPanel<P extends object>(
  load: () => Promise<{ default: (props: P) => ReactElement }>,
  name: string,
  options: { compact?: (props: P) => boolean | undefined; close?: (props: P) => void; modal?: boolean } = {},
) {
  const loadModule = () => load().catch((error: unknown) => {
    throw new PanelLoadError(error instanceof Error ? error.message : String(error));
  });
  // Compartido entre montajes: reabrir un panel ya descargado no vuelve a mostrar «Cargando…».
  let shared = lazy(loadModule);
  // Memo: App se repinta con cada evento del WS; el panel diferido (y el de dentro) solo cuando
  // cambian sus props.
  return memo(function DeferredPanel(props: P) {
    const [Panel, setPanel] = useState(() => shared);
    const [attempt, setAttempt] = useState(0);
    const close = options.close ? () => options.close?.(props) : undefined;
    const compact = options.compact?.(props) ?? false;
    const retry = () => {
      shared = lazy(loadModule);
      setPanel(() => shared);
      setAttempt((prev) => prev + 1);
    };
    const placeholder = (failed: boolean) => {
      const content = (
        <EmptyState
          art={failed ? 'signal' : 'tape'}
          compact={compact}
          busy={!failed}
          title={failed ? `No se pudo cargar ${name}` : `Cargando ${name}…`}
          actions={
            <>
              {failed && <button type="button" className="btn-primary" onClick={retry}>Reintentar</button>}
              {close && !options.modal && <button type="button" className="btn-ghost" onClick={close}>Cerrar</button>}
            </>
          }
        />
      );
      return options.modal && close ? (
        <ModalPlaceholder name={name} onClose={close}>{content}</ModalPlaceholder>
      ) : <div className={compact ? 'voice-dock' : 'stage-empty'}>{content}</div>;
    };
    return (
      <PanelLoadBoundary key={attempt} fallback={placeholder(true)}>
        <Suspense fallback={placeholder(false)}>
          <Panel {...(props as JSX.IntrinsicAttributes & PropsWithRef<P>)} />
        </Suspense>
      </PanelLoadBoundary>
    );
  });
}
