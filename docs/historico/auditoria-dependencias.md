# Auditoría de dependencias npm (bloque F) — 11/12/2026

Hecha con `npm audit --json` en `frontend/`, `backend/` y `desktop/`. La clasificación inicial la redactó agy (Gemini) y se revisó a mano: se comprobaron con `npm ls` las cadenas de dependencias y se miró cómo se usa cada paquete afectado.

## Resumen

| Paquete  | Antes                                | Después                              | Cambio aplicado |
|----------|--------------------------------------|--------------------------------------|-----------------|
| backend  | 0                                    | 0                                    | ninguno |
| frontend | 15 (2 crit, 9 high, 2 mod, 2 low)    | 8 (2 crit, 1 high, 3 mod, 2 low)     | `overrides` dentro de la misma versión mayor |
| desktop  | 12 (1 high, 11 mod)                  | 12 (1 high, 11 mod)                  | ninguno: todo es solo de compilación (ver abajo) |

Los hallazgos de producción con arreglo dentro de la misma versión mayor están cerrados. Los que quedan son:
- solo de desarrollo o compilación,
- o necesitan una versión mayor,
- o no se pueden explotar con el uso que se hace del paquete.

Verificación tras el cambio: `frontend` con 448 tests en verde y `npm run build` correcto. `backend` tiene 305 tests en verde y build, y `desktop` 125 tests de node en verde, aunque sin cambios. Además, `@mermaid-js/parser` parsea bien con el `lodash-es` nuevo.

## Arreglado

### frontend — `overrides` en `frontend/package.json`

```json
"overrides": {
  "lodash-es": "^4.18.1",
  "nanoid@^3": "^3.3.20"
}
```

- **lodash-es 4.17.21 → 4.18.1** (high: GHSA-r5fr-rjxr-66jc, inyección de código en `_.template`; GHSA-xxjr-mmjv-4gpg, prototype pollution en `_.unset`/`_.omit`). Llega a producción por esta cadena: `@excalidraw/excalidraw` → `@excalidraw/mermaid-to-excalidraw` → `@mermaid-js/parser` / `mermaid` → `langium` / `chevrotain` / `dagre-d3-es`. Es una versión menor dentro de 4.x. Con ella se cierra en cascada la cadena `@chevrotain/*`, `chevrotain`, `chevrotain-allstar`, `langium` y `@mermaid-js/parser`: 7 avisos high.
- **nanoid 3.3.3 → 3.3.20** en la copia que trae `@excalidraw/excalidraw` (high: GHSA-mwcw-c2x4-8c55 y otros). Es un parche dentro de 3.x.

`npm audit fix` sin `--force` no cambiaba nada en frontend, así que hizo falta el override. La opción `--force` bajaría Excalidraw a 0.17.6 y no se usó.

## Pendiente (no aplicado) y motivo

### frontend

| Hallazgo | Severidad | Alcance | Por qué no se aplica |
|---|---|---|---|
| `vitest` 3.x, `tinypool`, `@vitest/mocker` (GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr, GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8) | critical / moderate | **Solo tests** (devDependency, no entra al bundle) | El arreglo es subir a vitest ≥4.1.12 o 5.x, que es versión mayor. Los avisos afectan al runner y a su servidor de mocks, no a la app. **Recomendación:** subir a `vitest@^5` en una rama aparte, como ya tiene `backend/`, y revisar la config, los mocks y la compatibilidad con `vite@6` y `jsdom@26`. |
| `nanoid` 4.0.2 dentro de `@excalidraw/mermaid-to-excalidraw` | high | Producción (pizarra, conversión Mermaid) | El arreglo está en ≥5.1.16, una versión mayor que Excalidraw no declara. El paquete solo llama a `nanoid()` sin argumentos (12 usos). Los avisos necesitan tamaños no enteros, negativos, cero o desbordados, así que **no es explotable aquí**. Se resolverá al actualizar Excalidraw. |
| `katex` 0.16.x (GHSA-238p-pmpm-9mq7) y `mermaid` 11.x | low | Producción (vía mermaid-to-excalidraw) | El arreglo está en katex ≥0.18.2 y mermaid ≥12.2, que son versiones mayores. La severidad es baja: para aprovecharlo hace falta una prototype pollution previa. Se resolverá al actualizar Excalidraw. |
| `@excalidraw/excalidraw` / `@excalidraw/mermaid-to-excalidraw` | moderate | Producción | Solo aparecen por arrastrar los dos anteriores. `npm audit` propone bajar a 0.17.6, que es un retroceso, y no se hace. Hay que esperar a una 0.18.x o 0.19 que suba `mermaid-to-excalidraw` (ya va por 3.6.0). Es una **subida dudosa que decide el usuario**. |

### desktop

Los 12 avisos vienen de `electron-builder` (devDependency) y sus dependencias: `app-builder-lib`, `@electron/asar`, `@electron/universal`, `electron-winstaller`, `glob`, `minimatch`, `rimraf`, `temp` y `tar`. **Ninguno entra en la AppImage ni en el instalador.** `electron-updater`, la única dependencia de producción, no está afectada.

- **`tar` 7.5.24** (high, más de 20 avisos sobre symlinks y DoS al extraer). El arreglo está en `tar` ≥8.0.2, una versión mayor que además exige Node ≥22. `app-builder-lib@26` pide `tar@^7.5.7`, y forzar la 8 con un override podría romper la AppImage o el NSIS sin que los tests lo detecten. El riesgo real es bajo: solo extrae archivos de confianza (Electron y herramientas de build) en la máquina que compila.
- **`glob` / `minimatch` / `@electron/asar` y el resto** (moderate). `npm audit` propone bajar `electron-builder` a 24.13.3 (`--force`), lo que sería un retroceso. Se queda así.
- `npm audit fix` sin `--force` solo subía `electron-builder` de 26.18.0 a 26.18.1, una versión que npm publica con la etiqueta `v26` y no como `latest`, y **no cerraba ningún aviso**. Se descartó para no tocar sin motivo la cadena del instalador de Windows.
- **Recomendación:** cuando salga `electron-builder` 27 estable (ahora en `27.0.0-alpha.17`), subirlo en una rama propia. Habría que probar `npm run build:dir`, la AppImage con `publicar.sh` y el NSIS en el CI de Windows. Es una **subida dudosa que decide el usuario**, igual que Electron.

### backend

Sin hallazgos.
