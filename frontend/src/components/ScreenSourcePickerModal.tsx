import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AppWindow, Monitor, RefreshCw, X } from 'lucide-react';
import type { DesktopCaptureThumbnail, NativeCaptureSource } from '../utils/nativeBridge.js';
import { getFullscreenElement } from '../utils/fullscreenStage.js';
import { useModalDialog } from '../utils/useModalDialog.js';
import { EmptyState } from './ui/EmptyState.js';

type SourceFilter = 'all' | 'display' | 'window';
export type ScreenShareAudioScope = 'application' | 'system' | 'none';

export interface ScreenSourcePickerModalProps {
  open: boolean;
  sources: NativeCaptureSource[];
  loading: boolean;
  error: string | null;
  starting?: boolean;
  qualitySummary: string;
  onRefresh: () => void;
  onConfirm: (source: NativeCaptureSource, audio?: ScreenShareAudioScope) => void;
  showAudioScope?: boolean;
  defaultSystemAudio?: boolean;
  onFallbackPrimary?: () => void;
  onClose: () => void;
}

function sourceKindLabel(kind: string): string {
  if (kind === 'display') return 'Pantalla';
  if (kind === 'window') return 'Ventana';
  return 'Fuente';
}

export function formatSourceTitle(source: NativeCaptureSource): string {
  if (source.kind === 'display') {
    const match = /^\\\\\.\\DISPLAY(\d+)$/i.exec(source.title.trim());
    if (match) return `Pantalla ${match[1]}`;
  }
  return source.title;
}

/**
 * Attaches Electron `desktopCapturer` thumbnails onto `native-client` capture sources.
 * Matches windows by exact decimal HWND (`window:<id>`) first and falls back to title;
 * matches displays by `\\.\DISPLAY<n>` index or display order.
 */
export function mergeCaptureThumbnails(
  sources: NativeCaptureSource[],
  thumbnails: DesktopCaptureThumbnail[],
): NativeCaptureSource[] {
  if (thumbnails.length === 0) return sources;

  const byWindowId = new Map<string, DesktopCaptureThumbnail>();
  const byDisplayIndex = new Map<number, DesktopCaptureThumbnail>();
  const byName = new Map<string, DesktopCaptureThumbnail[]>();
  const sourceTitleCount = new Map<string, number>();

  for (const s of sources) {
    if (s.kind !== 'window') continue;
    const key = s.title.trim().toLocaleLowerCase();
    if (key) sourceTitleCount.set(key, (sourceTitleCount.get(key) ?? 0) + 1);
  }

  for (const t of thumbnails) {
    if (!t.thumbnailDataUrl) continue;
    if (t.windowId) byWindowId.set(t.windowId, t);
    if (typeof t.displayIndex === 'number') byDisplayIndex.set(t.displayIndex, t);
    const key = t.name.trim().toLocaleLowerCase();
    if (key) {
      const list = byName.get(key) ?? [];
      list.push(t);
      byName.set(key, list);
    }
  }

  let displaySeq = 0;
  return sources.map((source) => {
    let match: DesktopCaptureThumbnail | undefined;
    if (source.kind === 'display') {
      const m = /^\\\\\.\\DISPLAY(\d+)$/i.exec(source.title.trim());
      const idx = m ? Number(m[1]) - 1 : displaySeq;
      displaySeq++;
      match = byDisplayIndex.get(idx);
    } else if (source.kind === 'window') {
      match = byWindowId.get(source.id);
      if (!match) {
        const key = source.title.trim().toLocaleLowerCase();
        const candidates = byName.get(key);
        if (sourceTitleCount.get(key) === 1 && candidates && candidates.length === 1) {
          match = candidates[0];
        }
      }
    }
    return match?.thumbnailDataUrl ? { ...source, thumbnailUrl: match.thumbnailDataUrl } : source;
  });
}

function sortSources(sources: NativeCaptureSource[]): NativeCaptureSource[] {
  const rank = (kind: string) => (kind === 'display' ? 0 : kind === 'window' ? 1 : 2);
  return [...sources].sort((a, b) => rank(a.kind) - rank(b.kind));
}

export function ScreenSourcePickerModal({
  open,
  sources,
  loading,
  error,
  starting = false,
  qualitySummary,
  showAudioScope = false,
  defaultSystemAudio = true,
  onRefresh,
  onConfirm,
  onFallbackPrimary,
  onClose,
}: ScreenSourcePickerModalProps) {
  const { dialogRef, initialFocusRef } = useModalDialog(open, onClose);
  const [filter, setFilter] = useState<SourceFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [audioScope, setAudioScope] = useState<ScreenShareAudioScope>('none');

  const orderedSources = useMemo(() => sortSources(sources), [sources]);

  const counts = useMemo(() => {
    let displays = 0;
    let windows = 0;
    for (const s of orderedSources) {
      if (s.kind === 'display') displays++;
      else if (s.kind === 'window') windows++;
    }
    return { all: orderedSources.length, display: displays, window: windows };
  }, [orderedSources]);

  const filteredSources = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return orderedSources.filter((s) => {
      if (filter !== 'all' && s.kind !== filter) return false;
      if (!q) return true;
      return (
        formatSourceTitle(s).toLocaleLowerCase().includes(q) ||
        s.title.toLocaleLowerCase().includes(q)
      );
    });
  }, [orderedSources, filter, query]);

  // Reset transient filters when reopening the modal.
  useEffect(() => {
    if (!open) return;
    setFilter('all');
    setQuery('');
    setAudioScope(defaultSystemAudio ? 'system' : 'none');
  }, [defaultSystemAudio, open]);

  // Keep a valid visible selection (preferring the first display when opening).
  useEffect(() => {
    if (!open) return;
    if (filteredSources.length === 0) {
      setSelectedId(null);
      return;
    }
    if (selectedId && filteredSources.some((s) => s.id === selectedId)) return;
    const preferred = filteredSources.find((s) => s.kind === 'display') ?? filteredSources[0]!;
    setSelectedId(preferred.id);
  }, [open, filteredSources, selectedId]);

  if (!open) return null;

  const selectedSource = filteredSources.find((s) => s.id === selectedId) ?? null;
  const selectedWindow = selectedSource?.kind === 'window';
  const availableAudioScope = !selectedWindow && audioScope === 'application' ? 'none' : audioScope;

  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !starting) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="modal-card source-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Elige qué compartir"
        tabIndex={-1}
      >
        <header className="modal-header">
          <div className="source-picker-title-wrap">
            <h3>Elige qué compartir</h3>
            <span className="pill-quality">{qualitySummary}</span>
          </div>
          <div className="source-picker-header-actions">
            <button
              type="button"
              className="icon-btn-sm"
              onClick={onRefresh}
              disabled={loading || starting}
              aria-label="Actualizar lista"
              title="Actualizar lista de pantallas y ventanas"
            >
              <RefreshCw size={15} aria-hidden="true" />
            </button>
            <button
              ref={initialFocusRef}
              type="button"
              className="icon-btn-sm"
              onClick={onClose}
              disabled={starting}
              aria-label="Cerrar"
              title="Cerrar (Esc)"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="source-picker-body">
          <div className="source-picker-controls">
            <div className="settings-tabs source-picker-tabs" role="tablist" aria-label="Tipo de fuente">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                className={`settings-tab ${filter === 'all' ? 'active' : ''}`}
                onClick={() => setFilter('all')}
              >
                <span>Todas</span>
                <span className="saved-modal-count">{counts.all}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'display'}
                className={`settings-tab ${filter === 'display' ? 'active' : ''}`}
                onClick={() => setFilter('display')}
              >
                <Monitor size={14} aria-hidden="true" />
                <span>Pantallas</span>
                <span className="saved-modal-count">{counts.display}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'window'}
                className={`settings-tab ${filter === 'window' ? 'active' : ''}`}
                onClick={() => setFilter('window')}
              >
                <AppWindow size={14} aria-hidden="true" />
                <span>Ventanas</span>
                <span className="saved-modal-count">{counts.window}</span>
              </button>
            </div>
            <input
              type="text"
              className="ui-input source-picker-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar pantalla o ventana…"
              aria-label="Buscar pantalla o ventana"
              disabled={loading && orderedSources.length === 0}
            />
          </div>

          {error && (
            <div className="alert-banner" role="alert">
              {error}
            </div>
          )}

          {loading && orderedSources.length === 0 ? (
            <EmptyState
              art="tape"
              busy
              compact
              title="Buscando fuentes…"
              description="Consultando las pantallas y ventanas disponibles."
            />
          ) : error && orderedSources.length === 0 ? (
            <EmptyState
              art="signal"
              compact
              title="No se pudo listar"
              description="No se pudieron obtener las pantallas y ventanas del motor nativo."
              actions={
                <>
                  <button type="button" className="btn-primary btn-sm" onClick={onRefresh}>
                    <RefreshCw size={14} aria-hidden="true" />
                    Reintentar
                  </button>
                  {onFallbackPrimary && (
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={onFallbackPrimary}
                      disabled={starting}
                    >
                      {showAudioScope ? 'Compartir pantalla principal sin audio' : 'Compartir pantalla principal'}
                    </button>
                  )}
                </>
              }
            />
          ) : filteredSources.length === 0 ? (
            <EmptyState
              art="blank-tape"
              compact
              title="Sin coincidencias"
              description={
                query.trim()
                  ? 'Ninguna pantalla o ventana coincide con esa búsqueda.'
                  : 'No hay fuentes disponibles en esta categoría.'
              }
            />
          ) : (
            <div
              className="source-picker-grid"
              role="radiogroup"
              aria-label="Pantallas y ventanas disponibles"
            >
              {filteredSources.map((source) => {
                const selected = source.id === selectedId;
                const isDisplay = source.kind === 'display';
                return (
                  <button
                    key={source.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`source-picker-item${selected ? ' is-selected' : ''}`}
                    onClick={() => setSelectedId(source.id)}
                    onDoubleClick={() => {
                      if (!starting) onConfirm(source);
                    }}
                    disabled={starting}
                  >
                    <div className="source-picker-thumb" aria-hidden="true">
                      {source.thumbnailUrl ? (
                        <img src={source.thumbnailUrl} alt="" />
                      ) : (
                        <span className="source-picker-thumb-empty">
                          {isDisplay ? <Monitor size={28} /> : <AppWindow size={28} />}
                        </span>
                      )}
                    </div>
                    <div className="source-picker-item-head">
                      <span className="source-picker-icon" aria-hidden="true">
                        {isDisplay ? <Monitor size={16} /> : <AppWindow size={16} />}
                      </span>
                      <span className="source-picker-kind">{sourceKindLabel(source.kind)}</span>
                    </div>
                    <span className="source-picker-name" title={source.title}>
                      {formatSourceTitle(source)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {showAudioScope && selectedSource && (
            <label className="field-label">
              Audio de la transmisión
              <select
                value={availableAudioScope}
                disabled={starting}
                onChange={(event) => setAudioScope(event.target.value as ScreenShareAudioScope)}
              >
                <option value="none">Sin audio</option>
                {selectedWindow && <option value="application">Solo audio de esta aplicación</option>}
                <option value="system">Audio del sistema</option>
              </select>
            </label>
          )}
        </div>

        <footer className="source-picker-footer">
          <span className="source-picker-hint">
            {selectedSource ? (
              <>
                <strong>{sourceKindLabel(selectedSource.kind)}:</strong> {formatSourceTitle(selectedSource)}
              </>
            ) : (
              'Selecciona una pantalla o ventana para continuar.'
            )}
          </span>
          <div className="modal-actions">
            <button type="button" className="btn-ghost btn-sm" onClick={onClose} disabled={starting}>
              Cancelar
            </button>
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!selectedSource || starting || loading}
              onClick={() => {
                if (!selectedSource) return;
                if (showAudioScope) onConfirm(selectedSource, availableAudioScope);
                else onConfirm(selectedSource);
              }}
            >
              {starting ? 'Compartiendo…' : 'Compartir'}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    getFullscreenElement() ?? document.body,
  );
}
