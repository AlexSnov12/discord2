import { Component, type ErrorInfo, type ReactNode } from 'react';
import { EmptyState } from './EmptyState.js';

interface Props {
  /** Qué parte de la app falló, para el aviso («el chat», «la barra lateral»…). */
  name: string;
  children: ReactNode;
  /** Envuelve el aviso para que ocupe el hueco del panel (p. ej. un `<aside className="sidebar">`). */
  frame?: (content: ReactNode) => ReactNode;
  /** Al cambiar (otro canal, otra vista) se vuelve a intentar pintar el panel. */
  resetKey?: unknown;
  compact?: boolean;
}

/**
 * Límite de error de un panel: si el panel falla al pintarse, solo él muestra un aviso con
 * «Reintentar», y el resto de la app (la llamada, la playlist) sigue en marcha.
 */
export class PanelErrorBoundary extends Component<Props, { error: unknown; attempt: number }> {
  state: { error: unknown; attempt: number } = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`Fallo en ${this.props.name}`, error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error !== null && !Object.is(prev.resetKey, this.props.resetKey)) this.retry();
  }

  retry = () => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  render() {
    if (this.state.error === null) {
      // La key nueva tras «Reintentar» remonta el panel desde cero.
      return <PanelAttempt key={this.state.attempt}>{this.props.children}</PanelAttempt>;
    }
    const content = (
      <EmptyState
        art="signal"
        compact={this.props.compact}
        title={`Algo falló en ${this.props.name}`}
        description="El resto de la app sigue funcionando."
        actions={<button type="button" className="btn-primary" onClick={this.retry}>Reintentar</button>}
      />
    );
    return this.props.frame ? this.props.frame(content) : <div className="stage-empty" role="alert">{content}</div>;
  }
}

function PanelAttempt({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
