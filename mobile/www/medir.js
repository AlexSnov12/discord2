// Prueba de viabilidad (fase 0): micro → RTCPeerConnection en bucle local → <audio>, con un latido por segundo.
// Lo que se mira en logcat (líneas «MEDIR»): retraso del temporizador (dt), paquetes enviados y recibidos,
// muestras reproducidas, nivel del micro, visibilidad de la página, WebSocket de prueba y foco de audio.
'use strict';

// Sin empaquetar @capacitor/core, los plugins nativos se exponen en Capacitor.Plugins.
const Call = window.Capacitor && window.Capacitor.Plugins ? window.Capacitor.Plugins.Call : null;
const WS_URL = 'ws://localhost:8787';
const $ = (id) => document.getElementById(id);
const pantalla = [];
const state = { focus: 'none', ws: null, wsOpen: false, lastPong: 0, wsRetries: 0 };
let medicion = null;

function log(msg) {
  console.log(msg);
  pantalla.push(msg);
  if (pantalla.length > 30) pantalla.shift();
  $('log').textContent = pantalla.join('\n');
}

async function statsOf(pc, kind) {
  const out = {};
  (await pc.getStats()).forEach((r) => {
    if (r.type === kind && r.kind === 'audio') Object.assign(out, r);
  });
  return out;
}

function connectWs() {
  try {
    const ws = new WebSocket(WS_URL);
    state.ws = ws;
    ws.onopen = () => { state.wsOpen = true; };
    ws.onmessage = () => { state.lastPong = Date.now(); };
    ws.onclose = () => {
      state.wsOpen = false;
      if (medicion) { state.wsRetries += 1; setTimeout(connectWs, 2000); }
    };
    ws.onerror = () => undefined;
  } catch (e) {
    log('ws no disponible: ' + e.message);
  }
}

async function empezar() {
  if (medicion) return;
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  pc1.onicecandidate = (e) => e.candidate && pc2.addIceCandidate(e.candidate);
  pc2.onicecandidate = (e) => e.candidate && pc1.addIceCandidate(e.candidate);
  const audio = new Audio();
  audio.autoplay = true;
  pc2.ontrack = (e) => { audio.srcObject = e.streams[0]; audio.play().catch((err) => log('play: ' + err.message)); };
  mic.getTracks().forEach((t) => pc1.addTrack(t, mic));
  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription(pc1.localDescription);
  await pc2.setLocalDescription(await pc2.createAnswer());
  await pc1.setRemoteDescription(pc2.localDescription);

  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(mic).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);

  connectWs();
  let last = Date.now();
  let prev = { sent: 0, recv: 0, samples: 0 };
  const tick = async () => {
    const now = Date.now();
    const out = await statsOf(pc1, 'outbound-rtp');
    const inb = await statsOf(pc2, 'inbound-rtp');
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const cur = { sent: out.packetsSent || 0, recv: inb.packetsReceived || 0, samples: inb.totalSamplesReceived || 0 };
    if (state.wsOpen) state.ws.send(String(now));
    log('MEDIR ' + JSON.stringify({
      t: now,
      dt: now - last,
      vis: document.visibilityState,
      sent: cur.sent - prev.sent,
      recv: cur.recv - prev.recv,
      samples: cur.samples - prev.samples,
      rms: Number(Math.sqrt(sum / buf.length).toFixed(4)),
      ctx: ctx.state,
      track: mic.getAudioTracks()[0].readyState + (mic.getAudioTracks()[0].muted ? '/muted' : ''),
      ws: state.wsOpen ? now - state.lastPong : -1,
      wsRetries: state.wsRetries,
      focus: state.focus,
    }));
    last = now;
    prev = cur;
  };
  const timer = setInterval(() => { tick().catch((e) => log('tick: ' + e.message)); }, 1000);
  medicion = { mic, pc1, pc2, ctx, audio, timer };
  log('medición iniciada');
}

function parar() {
  if (medicion) {
    clearInterval(medicion.timer);
    medicion.mic.getTracks().forEach((t) => t.stop());
    medicion.pc1.close();
    medicion.pc2.close();
    medicion.ctx.close();
    medicion = null;
  }
  if (state.ws) state.ws.close();
  if (Call) Call.stop();
  log('parado');
}

document.addEventListener('visibilitychange', () => log('VISIBILIDAD ' + document.visibilityState + ' ' + Date.now()));
if (Call) {
  Call.addListener('audioFocus', (e) => { state.focus = e.state; log('FOCO ' + e.state + ' ' + Date.now()); });
  Call.addListener('hangup', () => { log('COLGAR desde la notificación'); parar(); });
}

$('permisos').onclick = async () => {
  if (Call) log('permisos: ' + JSON.stringify(await Call.requestPermissions()));
};
$('medir').onclick = () => empezar().catch((e) => log('error: ' + e.message));
$('servicio').onclick = async () => {
  if (!Call) return log('sin Capacitor');
  await Call.start({ title: 'En la sala · prueba', text: 'Midiendo voz en segundo plano' });
  log('servicio: ' + JSON.stringify(await Call.status()));
};
$('parar').onclick = parar;
$('real').onclick = () => { location.href = 'https://yo.jsnov.com/'; };
