# Bloque A: audio del motor nativo. Qué cambia y cómo probarlo

Cubre A1, A2, A3 (segunda parte), A4 y O1 de `docs/auditoria-transmision.md`. Todo está en
`native-client/` y llega con la AppImage (`publicar.sh`). Windows necesita el CI de Windows.

## Qué cambia

| Hallazgo | Cambio | Dónde |
|---|---|---|
| A1 | El micrófono pasa por el AEC3 de WebRTC (APM de `webrtc-sys`) contra lo que suena en el mezclador. Va activo por defecto y se apaga en modo música (estéreo). | `src/aec.rs`, `audio.rs` (`CaptureProcessor`) |
| A2 | Si un dispositivo da error, se queda mudo 2 s o desaparece, se reabre con reintentos (de 250 ms a 4 s). En Windows, una entrada elegida a mano espera al micrófono elegido. «Predeterminado» sigue al sistema. Las salidas pueden usar el dispositivo predeterminado mientras regresa el elegido. | `audio.rs` (`EndpointMonitor`) |
| A3 | En Linux, el micro pide periodos de 10 ms a cpal (antes eran 42,7 ms). | `audio.rs` (`mic_buffer_frames`) |
| A4 | Cada voz o audio de pantalla mantiene unos 20 ms de colchón: reproduce un ±0,1 % más rápido o más lento (±0,3 % si se aleja). El recorte a 200 ms tiene un fundido cruzado de 2 ms. | `mixer.rs` (`drift_step`) |
| O1 | Por pista: nivel del búfer, recortes, huecos y corrección de deriva en «Received audio stats». Cada 30 s salen además las estadísticas de NetEq (pérdidas, jitter, retraso del búfer, ocultación, estiramiento). | `mixer.rs`, `audio_stats.rs` |

Nuevo evento hacia la UI (aviso: toca `livekit_client.rs`, del bloque P, con un cambio mínimo):

```json
{"event":"audio_device_changed","data":{"kind":"output","state":"lost|reopened|switched","device_id":null}}
```

`device_id` es el id que conoce la UI (`null` = predeterminado). La sala muestra un aviso al perder la entrada y lo retira al recuperarla.

Variables de entorno para descartar problemas (en el `.desktop` o lanzando la AppImage a mano):

- `DISCORD2_NATIVE_AEC=0`: desactiva la cancelación de eco.
- `DISCORD2_MIC_PERIOD_MS=20` (o `0` para el valor por defecto de cpal): periodo del micro.
- `DISCORD2_NATIVE_AGC=0`: desactiva el AGC (ya existía).

Log: `~/.config/discord2-desktop/logs/native-client.log` (en Windows, la carpeta `logs` de la
app). Filtro útil:

```bash
grep -E "Mic stats|Audio device|Switching audio|Received audio|Audio I/O stats|short capture period|echo cancellation" ~/.config/discord2-desktop/logs/native-client.log
```

## Pruebas

### 1. Eco con los altavoces de la Steam Deck (A1)

1. La Deck en llamada con la app de escritorio, **sin cascos**, con los altavoces internos al
   60-80 %. La otra persona, en un PC con cascos.
2. La otra persona habla durante un minuto, con frases cortas y pausas. No debe oírse a sí misma.
3. Hablad los dos a la vez (doble habla): a la Deck se la tiene que seguir entendiendo. Puede
   bajar un poco de volumen un momento, pero no cortarse.
4. Repetid con `DISCORD2_NATIVE_AEC=0` para comparar: ahí sí debe volver el eco.

En el log:
- Al entrar: `Microphone speech AGC and echo cancellation agc_enabled=true aec_enabled=true`.
- Cada 30 s: `Mic stats … aec=true aec_delay_ms=… echo_frames=… echo_reduction_db=…`.
  - Con eco presente, `echo_reduction_db` debería pasar de unos 10 dB.
  - `aec_delay_ms` suele estar entre 20 y 150.
  - `echo_frames=0` significa que no sonaba nadie.
- No debe salir `Echo canceller failed`.

### 2. Cascos Bluetooth que se apagan (A2)

Probar en Linux (Deck o PC) y en Windows, con el ajuste en «Predeterminado» y con los cascos
elegidos a mano.

1. En llamada con cascos Bluetooth. Apagad los cascos.
   - Esperado: en menos de 1-2 s se oye por los altavoces. Si elegiste el micro de los cascos en Windows, comprueba desde el segundo equipo que el micro interno permanece en silencio. La sala debe avisar de la desconexión.
   - Log: `Audio device lost; re-opening kind=output reason=…`,
     `Audio device re-opened`, `Audio device event kind=output state=lost` y después `state=reopened`.
2. Volved a encender los cascos.
   - El micrófono elegido en Windows vuelve con el siguiente reintento (hasta 4 s después de que Windows lo detecte). El aviso desaparece y se conserva el silencio manual si estaba activado.
   - Las salidas elegidas a mano vuelven en unos 3 s
     (`Switching audio device reason=preferred_back`, `state=switched`).
   - En Windows con «Predeterminado»: vuelven cuando Windows los pone como predeterminados
     (`reason=default_changed`, en unos 2 s).
   - En Linux con «Predeterminado» lo mueve PipeWire, sin reabrir nada.
3. Windows: con «Predeterminado» y los altavoces sonando, conectad unos cascos nuevos. El sonido
   debe pasar a los cascos en unos 2 s (antes se quedaba en los altavoces).
4. Si un dispositivo no vuelve, debe aparecer `Audio device re-open failed; retrying` como mucho
   cada 10 intentos, nunca un bucle de errores.
5. En Windows, entra con el micrófono USB guardado y desconectado. Debes escuchar a la otra persona.
   Comprueba que Ajustes › Audio conserva el USB al guardar. Conéctalo y verifica que vuelve la voz.
   Repite la desconexión y elige «Predeterminado del sistema» para comprobar el cambio explícito.

### 3. Periodo de captura de 10 ms (A3)

- Log al entrar: `Microphone opened with a short capture period buffer_frames=1920`.
- En `Audio I/O stats kind="input"` debe verse `period_ms="10.0"`, no `42.7`.
- Si ALSA o PipeWire lo rechaza, sale `Short capture period refused; using the device default` y
  todo sigue como antes.
- En la Deck con un juego exigente, revisad `xruns` en `kind="input"`. Si suben frente a la
  versión anterior, probad `DISCORD2_MIC_PERIOD_MS=20` y avisad.

### 4. Deriva y recortes del mezclador (A4 y O1)

1. Alguien comparte pantalla con audio continuo (un vídeo o música) durante 15-30 minutos. Mejor
   si se escucha con cascos Bluetooth o USB, que tienen relojes peores.
2. En `Received audio stats track=…#…`:
   - `trims` debe quedarse en 0;
   - `buffer_avg_ms` debe estar estable, entre 30 y 80;
   - `speedup` o `slowdown` distintos de 0 indican que se está corrigiendo la deriva (es normal).
   - Antes, el retraso subía hasta 200 ms y luego se oía un chasquido.
3. Cada 30 s, mientras alguien habla, sale `Received audio NetEq stats track=… packets lost jitter_ms buffer_delay_ms target_delay_ms concealed_pct …`.
   - Si `concealed_pct` está por encima del 2 % o hay pérdidas por encima del 2 %, la línea sale como
     `WARN`: es un problema de red o del emisor, no del mezclador.

## Pendiente

- **CI de Windows:** el código es portable (solo usa la API de cpal), pero no se ha compilado en
  Windows. El seguimiento del predeterminado (sondeo cada 2 s) solo se activa fuera de Linux, así
  que hay que probarlo allí (prueba 2.3).
- **UI:** mostrar `audio_device_changed`, por ejemplo con un aviso «Se perdió el micrófono,
  reconectando…». Corresponde al frontend.
- **Silencios insertados en el emisor (A3, primera parte):** los cuenta el bloque P
  (`livekit_client.rs` y la cola de `NativeAudioSource`).
