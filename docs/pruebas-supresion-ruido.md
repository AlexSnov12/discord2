# Supresión de ruido IA con DeepFilterNet3: cómo probarla

Rama `feat/denoise-deepfilternet`. Solo afecta al **cliente de escritorio nativo**: en el navegador
sigue RNNoise en WASM.

## Qué cambia

- **Ajustes › Audio › Supresión de ruido IA** ahora tiene un selector **Modelo de IA**:
  - **DeepFilterNet3** (por defecto): red de 48 kHz que quita ruido no constante (teclado, clics,
    perros, platos, voces de fondo) sin dejar la voz «robótica». Añade unos 30 ms de retardo al
    micro respecto a RNNoise y gasta 1-3 ms de CPU por cada 10 ms de audio, en un hilo propio.
  - **RNNoise**: el de siempre, ligero, para equipos lentos.
- El control de volumen automático ya no sube lo que la IA considera ruido (antes amplificaba
  el residuo entre sílabas: fondo que «respira»).
- Micros que no van a 48 kHz (cascos Bluetooth en modo manos libres, 16 kHz): filtro anti-imagen
  tras el remuestreo; antes sonaban metálicos.
- El modo música estéreo avisa en Ajustes y en el log de que deja el micro **sin ningún
  procesado** (ni ruido, ni eco, ni volumen).

Si DeepFilterNet falla al cargar o no da abasto, el motor vuelve solo a RNNoise y lo dice en el log.

## Prueba en una llamada real (dos personas)

1. Instala el AppImage de prueba (o la versión que salga de esta rama) en tu equipo; la otra
   persona solo necesita escucharte (navegador o escritorio, da igual).
2. Entra en un canal de voz. Ajustes › Audio: activa **Supresión de ruido IA** y deja
   **DeepFilterNet3**.
3. Habla 20-30 s con ruido real: teclea fuerte mientras hablas, haz clic con el ratón, pon un
   ventilador o un vídeo con gente hablando de fondo.
4. Cambia a **RNNoise** (se aplica al momento, sin salir de la llamada) y repite lo mismo.
   Luego apaga la IA y deja solo **Supresión de ruido estándar (WebRTC)**.
5. Pregunta a la otra persona: ¿cuál quita más ruido? ¿cuál deja la voz más natural? ¿se cortan
   las palabras? ¿se nota el retardo?

Comparación a ciegas: arranca la app con la variable `DISCORD2_DENOISE` (manda sobre los ajustes)
y que la otra persona no sepa cuál es:

```bash
DISCORD2_DENOISE=dfn ./Discord2-*.AppImage
```

Valores: `dfn`, `rnnoise`, `webrtc` (solo la estándar), `off` (nada).
`DISCORD2_DFN_ATTEN_DB=100` quita el límite de atenuación de DeepFilterNet (por defecto 40 dB,
que deja un fondo de sala natural); prueba 100 si aún se cuela ruido o 25 si la voz suena rara.

## Qué mirar en el log

`~/.config/discord2-desktop/logs/native-client.log` (Windows:
`%APPDATA%\discord2-desktop\logs\native-client.log`):

- `DeepFilterNet3 noise suppression ready load_ms=…`: el modelo cargó (una vez por llamada).
- `Microphone AI noise suppression model switched deepfilter=true`: los fotogramas van por el hilo.
- `Mic stats … ai_model=Deepfilter dfn_frames=… dfn_avg_us=… dfn_max_us=… dfn_dropped=…`
  cada pocos segundos. `dfn_avg_us` es el coste por trama de 10 ms (10 000 µs = un núcleo
  entero). **`dfn_dropped` debe ser 0**: si sube, el equipo no da abasto (sale como aviso);
  pásate a RNNoise en ese equipo y avísame con el log.
- `Music mode (stereo): the microphone is sent without noise suppression…`: tienes el modo
  música activado.

## Comparar grabaciones sin llamada

Con cualquier grabación (WAV mono de 48 kHz y 16 bits;
`ffmpeg -i entrada.ogg -ac 1 -ar 48000 -c:a pcm_s16le entrada.wav`), en el contenedor de build:

```bash
DISCORD2_DENOISE_WAV=/src/entrada.wav cargo test --release --manifest-path native-client/Cargo.toml -- --ignored compare_wav_engines --nocapture
```

Escribe `entrada.wav.rnnoise.wav`, `.webrtc.wav`, `.dfn40.wav` y `.dfn100.wav` al lado.
Coste y retardo: `-- --ignored deepfilter_cost_per_frame denoiser_delay --nocapture`.
