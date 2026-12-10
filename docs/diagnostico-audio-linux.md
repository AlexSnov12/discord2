# Diagnóstico de audio en Linux (Steam Deck incluida)

Qué pedir a alguien en Linux cuando los demás se oyen a sí mismos en su transmisión, su voz
suena con estática o el sonido del juego se traba. Todo lo que sigue es de solo lectura.

## 1. Log del motor

Mientras transmite con audio del sistema, unos 2 minutos, que hable y que suene el juego. Luego:

```bash
grep -E "Audio I/O stats|Mic stats|Received audio stats|Playback limiter|System audio|Capturing system audio|promoted|priority|Opening audio|Microphone speech AGC|Noise suppression|echo filter|channel full|PipeWire" ~/.config/discord2-desktop/logs/native-client.log | tail -n 200
```

Cómo leerlo:

| Línea | Bien | Mal |
| --- | --- | --- |
| `System audio capture started backend=…` | `LinuxPipeWireApps echo_subtraction=false` | `LinuxCpalMonitor` / `LinuxMonitorProcess`: se usó el monitor y el filtro de eco (la línea anterior `Per-app PipeWire capture unavailable` dice por qué) |
| `System audio sources changed apps={…} excluded={…}` | el juego en `apps`; Discord 2 (`PipeWire ALSA [discord2-native-client]`, Chromium/`discord2-desktop`) en `excluded` | Discord 2 dentro de `apps` (pasar la línea completa) o el juego ausente |
| `Audio thread promoted to real-time (rtkit)` | aparece para `native-audio…`/`cpal…` y `native-sysaudio-pw` | `Could not raise audio thread priority`: sin rtkit, los hilos compiten con el juego |
| `Audio I/O stats kind=input` | `xruns=0`, `max_gap_ms` < 60, `measured_rate` ≈ `rate` | `xruns>0` o `max_gap_ms` de 100 o más: el micro pierde audio (estática/cortes en su voz) |
| `Audio I/O stats kind=output` | `xruns=0 underruns=0` | `underruns>0`: huecos al reproducir a los demás (red o periodo); `xruns>0`: el altavoz se quedó sin datos |
| `Audio I/O stats kind=system-audio` | `measured_rate` ≈ 48000 | por debajo de 48000 o `max_gap_ms` alto: el juego se traba en la captura |
| `period_ms` | periodo real que negoció cpal/PipeWire (25 ms por defecto en ALSA) | |
| `System audio channel full` / `Audio PCM channel full` | no aparece | el envío a LiveKit no da abasto (CPU) |
| `System audio echo filter diverged` | no aparece con `LinuxPipeWireApps` | solo en el camino de respaldo |
| `Mic stats` (emisor) | `raw_clipped=0`, `raw_peak_dbfs` por debajo de −3, `soft_clipped=0` | `raw_clipped>0`: el micro satura antes de llegar a la app (bajar la ganancia del micro en el sistema, en la Deck en Ajustes → Audio); `noise_floor_dbfs` por encima de −50: micro ruidoso (activar la supresión de ruido); `soft_clipped>0`: el AGC o la ganancia de entrada empujan la voz al recortador |
| `Received audio stats track=user-N` (receptor) | `near_clip=0`, `dips` 0 o muy pocos | `near_clip>0`: la voz ya llega recortada desde el emisor; `dips` frecuentes: huecos de 10 ms (silencio insertado por el emisor o pérdida de paquetes) |
| `Playback limiter active` (receptor) | no aparece | volumen de esa persona por encima del 100 % con una voz ya fuerte: el limitador trabaja |

Las líneas `Audio I/O stats`, `Mic stats` y `Received audio stats` salen cada 30 s, en `WARN`
cuando hay problemas. Para la «estática» en la voz de alguien hacen falta los dos logs a la vez:
el `Mic stats` de quien habla y el `Received audio stats` de quien escucha.

## 2. Grafo de PipeWire mientras transmite

```bash
pw-top -b -n 3 > pw-top.txt
```

Columnas útiles: `QUANT` y `RATE` (quantum y tasa del grafo y de cada nodo), `ERR` (xruns por
nodo, debe quedarse fijo) y `WAIT`/`BUSY` (si se acercan al quantum, la CPU no llega).
Nuestro nodo es `discord2-system-audio-<pid>` y el micro/altavoz salen como
`alsa_capture.discord2-native-client` / `alsa_playback.discord2-native-client`.

```bash
pw-dump > pw-dump.json
pw-link -l | grep -B1 -A3 discord2 > pw-links.txt
```

`pw-links.txt` debe mostrar el juego enlazado a `discord2-system-audio-…:input_FL/FR` y **ningún**
`discord2-native-client` ni `Chromium` enlazado a ese nodo.

Opcional, para el quantum global:

```bash
pw-metadata -n settings
```

## 3. Si el problema sigue

- Forzar el camino antiguo, para comparar: lanzar la AppImage con `DISCORD2_SYSTEM_AUDIO=monitor`.
- Probar sin tiempo real: `DISCORD2_AUDIO_RT=0`.
- Probar sin AGC del micro: `DISCORD2_NATIVE_AGC=0`.

En Modo Juego de la Steam Deck las variables van en las opciones de lanzamiento del acceso
directo de Steam: `DISCORD2_SYSTEM_AUDIO=monitor %command%`.

## Prueba con dos personas en Linux

A transmite y B mira. Los dos con la versión nueva y los auriculares quitados (altavoces, el peor
caso para el eco).

1. **Eco.** A comparte pantalla con audio del sistema y pone música o un juego. B habla
   seguido 30 s. B no debe oírse a sí mismo en la transmisión de A. En el log de A debe
   aparecer `backend=LinuxPipeWireApps` y una línea `System audio sources changed` con B fuera
   de `apps`. Sube el volumen de B en A al 200 %: sigue sin eco.
2. **Sonidos de la app.** A deja sonar la playlist o los sonidos de Discord 2. B no los oye en
   la transmisión, solo el juego.
3. **Volumen.** A baja el volumen general del sistema casi al mínimo. B sigue oyendo el juego
   al mismo nivel: se captura antes del volumen maestro, igual que en Windows. Bajar el volumen
   del juego en el mezclador de A sí lo baja para B.
4. **Carga.** A juega algo exigente (o `stress-ng --cpu 0` en un terminal) mientras transmite a
   720p60 y habla. B escucha 2 minutos: sin chasquidos en la voz de A ni cortes en el juego. En
   el log de A, `Audio I/O stats` de `input` y `system-audio` con `xruns=0`, y
   `promoted to real-time`.
5. **Micro ruidoso.** A desactiva la supresión de ruido. En las pausas entre frases B no debe
   oír subir un siseo de fondo, aunque la voz de A suene algo más baja que con la supresión.
6. **Reproducción en B.** Con A hablando y transmitiendo, en el log de B `kind=output` debe
   mostrar `underruns` bajos, como mucho alguno por minuto con mala red, y la voz de A sin
   chasquidos.
7. **Respaldo.** A repite el punto 1 con `DISCORD2_SYSTEM_AUDIO=monitor`. Debe funcionar como
   antes, con el filtro de eco. Así se comprueba que el camino de respaldo sigue vivo.
