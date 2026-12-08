import { Component, lazy, Suspense, type ReactNode } from 'react';
import { EmptyState } from '../components/ui/EmptyState.js';
import type { WhiteboardPanelProps } from './WhiteboardPanel.js';

/** Excalidraw is heavy: the Pizarrón chunk only loads when the panel is opened. */
const WhiteboardPanel = lazy(() => import('./WhiteboardPanel.js'));

class ChunkErrorBoundary extends Component<{ onRetry: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="stage-empty">
        <EmptyState
          art="signal"
          title="Sin señal"
          description="No se pudo cargar el pizarrón. Comprueba la conexión y vuelve a intentarlo."
          actions={
            <button type="button" className="btn-primary" onClick={this.props.onRetry}>
              Reintentar
            </button>
          }
        />
      </div>
    );
  }
}

/**
 * Entry point used by App: lazy-loads the Pizarrón with Mixtape loading and error states.
 * Kept small and eager so App.tsx only needs one element. Browsers cache a failed dynamic
 * import, so "Reintentar" reloads the app instead of importing again.
 */
export function WhiteboardView({
  reload = () => window.location.reload(),
  ...props
}: WhiteboardPanelProps & { reload?: () => void }) {
  return (
    <ChunkErrorBoundary onRetry={reload}>
      <Suspense
        fallback={
          <div className="stage-empty">
            <EmptyState
              art="tape"
              busy
              title="Rebobinando el pizarrón"
              description="Cargando las herramientas de dibujo…"
            />
          </div>
        }
      >
        <WhiteboardPanel {...props} />
      </Suspense>
    </ChunkErrorBoundary>
  );
}
