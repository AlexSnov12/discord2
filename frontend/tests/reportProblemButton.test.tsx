import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  PROBLEM_CATEGORIES,
  ReportProblemButton,
} from '../src/components/ReportProblemButton.js';

describe('ReportProblemButton', () => {
  it('exporta todas las categorías esperadas con sus claves y textos', () => {
    expect(PROBLEM_CATEGORIES.map(({ key, label }) => [key, label])).toEqual([
      ['cortes', 'La voz se corta'],
      ['robotica', 'Voz robótica o metálica'],
      ['eco', 'Hay eco'],
      ['no_me_oyen', 'No me oyen'],
      ['no_oigo', 'No oigo a alguien'],
      ['retraso', 'Mucho retraso'],
      ['ruido', 'Ruido o zumbido'],
      ['pantalla_congelada', 'La pantalla se congela'],
      ['pantalla_borrosa', 'La pantalla se ve borrosa'],
      ['pantalla_negra', 'La pantalla sale en negro'],
      ['otro', 'Otra cosa'],
    ]);
  });

  it('abre el diálogo agrupado, deshabilita Enviar sin selección, envía dos categorías y muestra el aviso ~3 s', () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const onSubmit = vi.fn();
    render(<ReportProblemButton onSubmit={onSubmit} />);

    const trigger = screen.getByRole('button', { name: 'Reportar problema' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Reportar problema' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(within(dialog).getByRole('group', { name: 'Voz' })).toBeInTheDocument();
    expect(within(dialog).getByRole('group', { name: 'Pantalla' })).toBeInTheDocument();
    expect(screen.getByLabelText('La voz se corta')).toHaveFocus();

    const submitBtn = screen.getByRole('button', { name: 'Enviar' });
    expect(submitBtn).toBeDisabled();

    fireEvent.click(screen.getByLabelText('La voz se corta'));
    fireEvent.click(screen.getByLabelText('La pantalla se ve borrosa'));
    expect(submitBtn).toBeEnabled();

    fireEvent.click(submitBtn);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(['cortes', 'pantalla_borrosa']);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Gracias, quedó registrado');

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(status).toHaveTextContent('');
  });

  it('cierra con Escape sin enviar y devuelve el foco al botón', () => {
    const onSubmit = vi.fn();
    render(<ReportProblemButton onSubmit={onSubmit} />);

    const trigger = screen.getByRole('button', { name: 'Reportar problema' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByLabelText('Hay eco'));

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Al volver a abrir no conserva marcas anteriores.
    fireEvent.click(trigger);
    expect(screen.getByLabelText('Hay eco')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeDisabled();
  });

  it('cierra con Cancelar y con clic fuera sin enviar', () => {
    const onSubmit = vi.fn();
    render(
      <div>
        <ReportProblemButton onSubmit={onSubmit} />
        <button type="button">fuera</button>
      </div>,
    );

    const trigger = screen.getByRole('button', { name: 'Reportar problema' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.mouseDown(screen.getByRole('button', { name: 'fuera' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('respeta la prop disabled y no abre cuando está deshabilitado', () => {
    const onSubmit = vi.fn();
    render(<ReportProblemButton onSubmit={onSubmit} disabled />);

    const trigger = screen.getByRole('button', { name: 'Reportar problema' });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
