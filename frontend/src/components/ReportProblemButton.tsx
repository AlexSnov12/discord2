import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Flag } from 'lucide-react';

export type ProblemCategory =
  | 'cortes'
  | 'robotica'
  | 'eco'
  | 'no_me_oyen'
  | 'no_oigo'
  | 'retraso'
  | 'ruido'
  | 'pantalla_congelada'
  | 'pantalla_borrosa'
  | 'pantalla_negra'
  | 'otro';

export type ProblemCategoryGroup = 'voz' | 'pantalla' | 'otro';

export interface ProblemCategoryItem {
  key: ProblemCategory;
  label: string;
  group: ProblemCategoryGroup;
}

export const PROBLEM_CATEGORIES: readonly ProblemCategoryItem[] = [
  { key: 'cortes', label: 'La voz se corta', group: 'voz' },
  { key: 'robotica', label: 'Voz robótica o metálica', group: 'voz' },
  { key: 'eco', label: 'Hay eco', group: 'voz' },
  { key: 'no_me_oyen', label: 'No me oyen', group: 'voz' },
  { key: 'no_oigo', label: 'No oigo a alguien', group: 'voz' },
  { key: 'retraso', label: 'Mucho retraso', group: 'voz' },
  { key: 'ruido', label: 'Ruido o zumbido', group: 'voz' },
  { key: 'pantalla_congelada', label: 'La pantalla se congela', group: 'pantalla' },
  { key: 'pantalla_borrosa', label: 'La pantalla se ve borrosa', group: 'pantalla' },
  { key: 'pantalla_negra', label: 'La pantalla sale en negro', group: 'pantalla' },
  { key: 'otro', label: 'Otra cosa', group: 'otro' },
];

const VOICE_CATEGORIES = PROBLEM_CATEGORIES.filter((c) => c.group === 'voz');
const SCREEN_CATEGORIES = PROBLEM_CATEGORIES.filter((c) => c.group === 'pantalla');
const OTHER_CATEGORIES = PROBLEM_CATEGORIES.filter((c) => c.group === 'otro');

const FOCUSABLE = 'input:not([disabled]), button:not([disabled])';
const NOTICE_DURATION_MS = 3000;

export interface ReportProblemButtonProps {
  onSubmit: (cats: ProblemCategory[]) => void;
  disabled?: boolean;
}

/**
 * Botón de la barra de llamada para avisar de un fallo técnico solo mediante categorías
 * cerradas (sin texto libre) para enviarlo como registro de diagnóstico.
 */
export function ReportProblemButton({ onSubmit, disabled = false }: ReportProblemButtonProps) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<ProblemCategory>>(() => new Set());
  const [notice, setNotice] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const titleId = useId();

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setSelected(new Set());
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (disabled && open) close(false);
  }, [disabled, open, close]);

  useEffect(() => () => clearNoticeTimer(), [clearNoticeTimer]);

  useEffect(() => {
    if (!open) return;
    popoverRef.current?.querySelector<HTMLElement>('input[type="checkbox"]')?.focus();

    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close(false);
    };
    // Permite cerrar también cuando el foco está fuera del popover (p. ej. botón Atrás en Android).
    const onDocumentKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(true);
      }
    };

    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onDocumentKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onDocumentKeyDown);
    };
  }, [open, close]);

  const toggleCategory = (key: ProblemCategory) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleToggleOpen = () => {
    if (open) {
      close(false);
    } else {
      clearNoticeTimer();
      setNotice(false);
      setOpen(true);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (selected.size === 0) return;
    const cats = PROBLEM_CATEGORIES.filter((c) => selected.has(c.key)).map((c) => c.key);
    onSubmit(cats);
    close(true);
    clearNoticeTimer();
    setNotice(true);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(false);
    }, NOTICE_DURATION_MS);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === 'Tab' && popoverRef.current) {
      const items = Array.from(popoverRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const renderOption = (item: ProblemCategoryItem) => (
    <label key={item.key} className="report-problem-option">
      <input
        type="checkbox"
        checked={selected.has(item.key)}
        onChange={() => toggleCategory(item.key)}
      />
      <span>{item.label}</span>
    </label>
  );

  return (
    <div className="report-problem-anchor" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={`control-btn report-problem-btn ${open ? 'active' : ''}`.trim()}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Reportar problema"
        title="Reportar problema"
        onClick={handleToggleOpen}
      >
        <Flag size={18} aria-hidden="true" />
      </button>

      {open && (
        <div
          ref={popoverRef}
          className="report-problem-popover"
          role="dialog"
          aria-labelledby={titleId}
        >
          <form className="report-problem-form" onSubmit={handleSubmit}>
            <div className="report-problem-head">
              <h3 id={titleId} className="report-problem-title">
                Reportar problema
              </h3>
              <p className="report-problem-hint">
                Marca qué falla. Solo se envían estas categorías.
              </p>
            </div>

            <fieldset className="report-problem-group">
              <legend>Voz</legend>
              <div className="report-problem-list">
                {VOICE_CATEGORIES.map(renderOption)}
              </div>
            </fieldset>

            <fieldset className="report-problem-group">
              <legend>Pantalla</legend>
              <div className="report-problem-list">
                {SCREEN_CATEGORIES.map(renderOption)}
              </div>
            </fieldset>

            <div className="report-problem-other">
              {OTHER_CATEGORIES.map(renderOption)}
            </div>

            <div className="report-problem-actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => close(true)}
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="btn-primary btn-sm"
                disabled={selected.size === 0}
              >
                Enviar
              </button>
            </div>
          </form>
        </div>
      )}

      <div
        className="report-problem-notice"
        role="status"
        aria-live="polite"
      >
        {notice ? 'Gracias, quedó registrado' : ''}
      </div>
    </div>
  );
}
