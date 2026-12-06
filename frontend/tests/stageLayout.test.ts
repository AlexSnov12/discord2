import { describe, it, expect } from 'vitest';
import { bestFit } from '../src/utils/stageLayout.js';

describe('bestFit', () => {
  it('devuelve ceros cuando la cantidad o las dimensiones son 0 o inválidas', () => {
    const empty = { cols: 0, rows: 0, tileWidth: 0, tileHeight: 0 };
    expect(bestFit(0, 1280, 720, 12)).toEqual(empty);
    expect(bestFit(-3, 1280, 720, 12)).toEqual(empty);
    expect(bestFit(3, 0, 720, 12)).toEqual(empty);
    expect(bestFit(3, 1280, 0, 12)).toEqual(empty);
    expect(bestFit(3, -100, 720, 12)).toEqual(empty);
    expect(bestFit(3, Number.NaN, 720, 12)).toEqual(empty);
    expect(bestFit(3, 1280, 720, 12, 0)).toEqual(empty);
  });

  it('elige filas y columnas óptimas para 1, 2, 3, 5 y 9 tarjetas en contenedor 16:9 amplio', () => {
    const f1 = bestFit(1, 1280, 720, 12);
    expect(f1).toEqual({ cols: 1, rows: 1, tileWidth: 1280, tileHeight: 720 });

    const f2 = bestFit(2, 1280, 720, 12);
    expect(f2.cols).toBe(2);
    expect(f2.rows).toBe(1);
    expect(f2.tileWidth).toBe(634);

    const f3 = bestFit(3, 1280, 720, 12);
    expect(f3.cols).toBe(2);
    expect(f3.rows).toBe(2);
    expect(f3.tileWidth).toBe(629);

    const f5 = bestFit(5, 1280, 720, 12);
    expect(f5.cols).toBe(3);
    expect(f5.rows).toBe(2);
    expect(f5.tileWidth).toBe(418);

    const f9 = bestFit(9, 1280, 720, 12);
    expect(f9.cols).toBe(3);
    expect(f9.rows).toBe(3);
    expect(f9.tileWidth).toBe(412);
  });

  it('se adapta a contenedores anchos tipo tira y a contenedores estrechos/altos', () => {
    // Tira horizontal (participantes debajo de una transmisión)
    const strip5 = bestFit(5, 1200, 160, 8);
    expect(strip5.cols).toBe(5);
    expect(strip5.rows).toBe(1);
    expect(strip5.tileWidth).toBe(233);

    // Contenedor estrecho y alto: apila en una sola columna
    const tall3 = bestFit(3, 300, 900, 10);
    expect(tall3.cols).toBe(1);
    expect(tall3.rows).toBe(3);
    expect(tall3.tileWidth).toBe(300);

    const tall5 = bestFit(5, 320, 900, 10);
    expect(tall5.cols).toBe(1);
    expect(tall5.rows).toBe(5);
    expect(tall5.tileWidth).toBe(305);
  });

  it('respeta la relación 16:9 y nunca excede el contenedor', () => {
    const counts = [1, 2, 3, 5, 9];
    const containers = [
      { width: 1280, height: 720, gap: 12 },
      { width: 1200, height: 160, gap: 8 },
      { width: 320, height: 800, gap: 10 },
      { width: 500, height: 500, gap: 12 },
      { width: 1920, height: 1080, gap: 16 },
    ];

    for (const { width, height, gap } of containers) {
      for (const count of counts) {
        const fit = bestFit(count, width, height, gap);
        expect(fit.cols * fit.rows).toBeGreaterThanOrEqual(count);
        expect(fit.tileWidth).toBeGreaterThan(0);
        expect(fit.tileHeight).toBeGreaterThan(0);
        expect(fit.tileWidth / fit.tileHeight).toBeCloseTo(16 / 9, 4);

        const totalW = fit.cols * fit.tileWidth + gap * (fit.cols - 1);
        const totalH = fit.rows * fit.tileHeight + gap * (fit.rows - 1);
        expect(totalW).toBeLessThanOrEqual(width);
        expect(totalH).toBeLessThanOrEqual(height + 1e-6);
      }
    }
  });

  it('respeta maxTileWidth y desempata evitando huecos y siguiendo la orientación', () => {
    const capped1 = bestFit(1, 1280, 720, 12, 16 / 9, 480);
    expect(capped1).toEqual({ cols: 1, rows: 1, tileWidth: 480, tileHeight: 270 });

    const capped2Wide = bestFit(2, 1600, 1000, 12, 16 / 9, 480);
    expect(capped2Wide.cols).toBe(2);
    expect(capped2Wide.rows).toBe(1);
    expect(capped2Wide.tileWidth).toBe(480);

    const capped4 = bestFit(4, 1600, 1000, 12, 16 / 9, 480);
    expect(capped4.cols).toBe(2);
    expect(capped4.rows).toBe(2);
    expect(capped4.tileWidth).toBe(480);
  });
});
