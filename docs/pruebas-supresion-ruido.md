# Supresión de ruido IA del micrófono

Ajustes › Audio › **Supresión de ruido IA** (activada por defecto). Qué hace cada plataforma:

| Plataforma | Motor | Retardo añadido | CPU medida (10 ms de audio) |
| --- | --- | --- | --- |
| Escritorio (motor nativo) | DeepFilterNet3 (o RNNoise a elegir) en su propio hilo | ~30 ms (RNNoise ~10 ms) | 0,16-0,9 ms en un Ryzen 5 5600G (2-9 % de un núcleo) |
| Navegador y Android | RNNoise (WebAssembly, en un AudioWorklet) + puerta de voz | ~19 ms | ~0,11 ms en V8 del mismo equipo (~1 % de un núcleo) |

Controles comunes:

- **Intensidad**: suave / media / fuerte = límite de atenuación de 14 / 22 / 32 dB. La IA nunca baja
  nada más que eso: deja un fondo de sala natural en lugar de la voz «robótica» o «bajo el agua» de
  la supresión total. Por encima de ~25 dB DeepFilterNet3 empieza a trocear la voz cuando se teclea
  mientras se habla (medido abajo). Nativo: `ai_attenuation_db` por IPC, se aplica en vivo.
- **Puerta de voz**: baja 15 dB más lo que queda entre frases. En el navegador se guía por la
  probabilidad de voz de RNNoise y por el nivel de la voz propia (sube rápido y baja lento), así
  que las voces lejanas no la abren tan fácil; una vez abierta, cualquier sílaba la mantiene (200 ms
  de espera). Lo que suena casi tan fuerte como tu voz también la abre, pero solo con una
  probabilidad de voz de al menos 0,25: un golpe de teclado junto al micro ya no la abre 200 ms.
  En el nativo es la «Puerta de ruido automática» de los filtros de voz (por nivel, sin este ajuste).
- **Sitio con gente** (navegador y Android, con la puerta activa): puerta más estricta. Abre solo con
  una voz a menos de 12 dB de la tuya, la mantiene solo a menos de 15 dB, cierra 30 dB y el nivel
  de tu voz apenas baja con las voces de alrededor (unos 10 s en lugar de 1 s). `CROWDED_GATE_TUNING`.
- Con la IA activa **se apaga la supresión del navegador** (WebRTC NS de `getUserMedia`): apiladas
  bajan la voz 3 dB y la cortan siete veces más (tabla abajo).

Código: `frontend/src/utils/voiceCleaner.ts` (DSP puro: tramas de 10 ms, límite, puerta),
`rnnoiseWasm.ts` (carga el wasm de `public/rnnoise/` y conserva la probabilidad de voz),
`voiceCleanerWorklet.ts` y `micProcessor.ts`; en el motor, `native-client/src/audio.rs`
(`Denoiser`, `InputControls::ai_attenuation_db`) y `denoise_dfn.rs`.

## Medidas (banco sintético)

Voz limpia (~29 s, 8 frases con pausas) mezclada con ruidos generados: teclado (12 dB de SNR),
ventilador (5 dB), voces de fondo (8 dB, tres hablantes con eco de sala), calle (5 dB, tráfico,
cláxones y frenos) y todo junto (5 dB), más un suelo de micrófono a −70 dBFS. Métricas, con la
salida alineada con la voz limpia:

- **RR**: reducción del ruido en las pausas (dB, más es mejor).
- **Cortes**: % de tramas de voz que salen más de 10 dB por debajo de la voz limpia (menos es mejor).
- **SI-SDR**: distorsión total (dB, más es mejor; no sirve para WebRTC NS, que desfasa la señal).

| Configuración | Teclado RR / cortes | Ventilador | Voces de fondo | Calle | Todo | Todo SI-SDR |
| --- | --- | --- | --- | --- | --- | --- |
| Web antes (RNNoise del paquete) | 13,9 / 0,2 | 25,3 / 4,3 | 1,3 / 3,9 | 28,0 / 0,8 | 12,9 / 3,5 | 8,5 |
| Web: NS del navegador + RNNoise | 11,8 / 0,4 | 30,8 / 13,2 | 2,6 / 6,8 | 35,1 / 6,9 | 17,2 / 15,5 | — |
| **Web nuevo (RNNoise, media + puerta)** | 15,7 / 1,0 | 20,8 / 2,0 | 1,2 / 2,8 | 26,7 / 1,5 | 12,4 / 2,2 | 8,5 |
| Web GTCRN (descartado) | 22,6 / 3,8 | 22,6 / 2,3 | 2,1 / 34,5 | 23,2 / 0,5 | 15,2 / 13,9 | 5,7 |
| Nativo RNNoise sin límite | 13,0 / 0,2 | 19,7 / 4,0 | 1,2 / 3,9 | 28,3 / 0,8 | 12,9 / 3,8 | 8,5 |
| Nativo DFN3 40 dB (rama original) | 27,8 / 8,4 | 18,9 / 3,0 | 6,1 / 19,5 | 22,3 / 1,7 | 15,6 / 5,4 | 10,9 |
| Nativo DFN3 22 dB | 20,9 / 3,4 | 16,3 / 1,4 | 5,7 / 15,4 | 18,3 / 0,6 | 14,1 / 3,3 | 10,7 |
| **Nativo DFN3 22 dB + filtros y puerta** | 20,9 / 3,6 | 23,4 / 2,5 | 5,8 / 15,6 | 26,4 / 1,5 | 14,7 / 3,8 | 8,7* |
| Nativo DFN3 16 dB + filtros y puerta | 15,7 / 1,1 | 17,8 / 0,5 | 5,3 / 11,4 | 20,8 / 0,3 | 13,2 / 2,0 | 8,5* |

\* El paso alto de 80 Hz de los filtros baja el SI-SDR sin que se oiga peor.

Lo que dicen los números:

- **DeepFilterNet3 es el mejor en escritorio**: con teclado y voces de fondo quita mucho más que
  RNNoise (21 frente a 13 dB y 6 frente a 1 dB) y distorsiona menos con ruido constante.
- **Con 40 dB trocea la voz** si se teclea mientras se habla (8 % de cortes alrededor de cada
  tecla): de ahí la intensidad media de 22 dB.
- **Las voces de fondo no las separa ningún modelo**: RNNoise las deja pasar enteras. DFN3 las baja,
  pero cuando la otra voz está casi tan alta como la propia, a veces baja también la del usuario.
  En una sala con gente hablando, la intensidad «suave» deja menos cortes.
- **En el navegador RNNoise sigue siendo la opción**: GTCRN (incluido en el mismo paquete) corta la
  voz con voces de fondo y gasta tres veces más. DFN3 en WebAssembly no es viable en un AudioWorklet de
  móvil (sin SIMD afinado, varias veces más lento que el nativo). El límite de atenuación reduce a la
  mitad los cortes de RNNoise, y la puerta recupera el ruido de las pausas.

### Puerta del navegador: teclado y «Sitio con gente» (24-12-2026)

Mismo banco y métricas, con la voz limpia regenerada con `espeak-ng` (la del informe original no se
conservó), así que las cifras absolutas no se comparan con la tabla de arriba, solo entre sí.
Intensidad media y puerta activa. RR / cortes:

| Configuración | Teclado (12 dB) | Teclado junto al micro (0 dB) | Voces de fondo (8 dB) | Voces lejanas (15 dB) | Calle | Todo |
| --- | --- | --- | --- | --- | --- | --- |
| Puerta anterior (lo fuerte la abre siempre) | 14,9 / 0,9 | 14,2 / 1,1 | 1,4 / 0,4 | 1,6 / 0,3 | 26,9 / 2,0 | 15,4 / 2,3 |
| **Puerta actual** (lo fuerte necesita voz ≥ 0,25) | 16,0 / 0,9 | 15,6 / 1,1 | 1,4 / 0,4 | 1,6 / 0,3 | 26,9 / 2,0 | 15,8 / 2,4 |
| **Sitio con gente** | 17,0 / 2,4 | — | 2,0 / 0,9 | 6,5 / 1,9 | 31,0 / 2,8 | 18,3 / 3,6 |

- El umbral de voz en la regla de «fuerte» no sube los cortes en ningún escenario (probados 0,05 a
  0,3; desde 0,25 da lo mismo que quitar la regla) y quita 1-1,5 dB más de teclado.
- «Sitio con gente» baja 5 dB las voces lejanas, que la puerta normal deja pasar enteras, a cambio de
  algo más de cortes (1-2 puntos). Con voces casi tan altas como la tuya (8 dB) no hay puerta que
  las separe.

## Repetir las medidas

Motor nativo (en el contenedor de build, WAV mono de 48 kHz y 16 bits):

```bash
DISCORD2_DENOISE_WAV=/src/entrada.wav \
DISCORD2_DENOISE_VARIANTS="rnnoise;rnnoise:22:gate;dfn:22;dfn:22:gate" \
  cargo test --release --manifest-path native-client/Cargo.toml -- --ignored compare_wav_engines --nocapture
```

Cada variante es `motor[:límite dB][:gate]` (`motor` = `rnnoise`, `webrtc` o `dfn`; `gate` añade
los filtros de voz de la llamada) y escribe `entrada.wav.<variante>.wav`. Coste y retardo:
`-- --ignored deepfilter_cost_per_frame denoiser_delay --nocapture`.

En una llamada: `DISCORD2_DENOISE=dfn|rnnoise|webrtc|off ./Discord2-*.AppImage` fuerza un motor
para compararlos a ciegas, y `DISCORD2_DFN_ATTEN_DB=<dB>` fuerza el límite (100 = sin límite).

## Qué mirar en el log del motor

`~/.config/discord2-desktop/logs/native-client.log` (Windows: `%APPDATA%\discord2-desktop\logs\`):

- `DeepFilterNet3 noise suppression ready load_ms=… atten_lim_db=…`: modelo cargado.
- `DeepFilterNet3 attenuation limit changed`: se cambió la intensidad en vivo.
- `Mic stats … dfn_avg_us=… dfn_dropped=…`: coste por trama (10 000 µs = un núcleo entero).
  `dfn_dropped` debe ser 0; si sube, el equipo no da abasto: elige RNNoise en ese equipo.
