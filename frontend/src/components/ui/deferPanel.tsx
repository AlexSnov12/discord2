import { Component, Suspense, lazy, useState, type PropsWithRef, type ReactElement, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { EmptyState } from './EmptyState.js';
import { useModalDialog } from '../../utils/useModalDialog.js';

class PanelLoadBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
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
  return function DeferredPanel(props: P) {
    const [Panel, setPanel] = useState(() => lazy(load));
    const [attempt, setAttempt] = useState(0);
    const close = options.close ? () => options.close?.(props) : undefined;
    const compact = options.compact?.(props) ?? false;
    const retry = () => {
      setPanel(() => lazy(load));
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
  };
}
