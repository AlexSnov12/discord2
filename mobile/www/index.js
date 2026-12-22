// Primera pantalla: elegir el servidor. Shell.checkServer sigue las redirecciones (una dirección corta, por
// ejemplo) y devuelve el origen final; si no coincide con lo escrito se avisa «Se usará …» antes de guardarlo.
// Shell.setServer comprueba otra vez, guarda el origen final y recarga la app.
'use strict';
const Shell = window.Capacitor && window.Capacitor.Plugins ? window.Capacitor.Plugins.Shell : null;
const form = document.getElementById('form');
const input = document.getElementById('server');
const error = document.getElementById('error');
const notice = document.getElementById('notice');
const go = document.getElementById('go');
/** Origen final ya comprobado para lo escrito ahora (null hasta comprobarlo). */
let confirmed = null;

if (Shell) {
  Shell.getServer().then((s) => {
    document.getElementById('version').textContent = 'Versión ' + s.version;
    if (s.url) input.value = s.url;
  });
}

function setBusy(busy, label) {
  go.disabled = busy;
  go.textContent = label;
}

input.addEventListener('input', () => {
  confirmed = null;
  notice.hidden = true;
  error.textContent = '';
  setBusy(false, 'Conectar');
});

async function save(url) {
  setBusy(true, 'Abriendo…');
  await Shell.setServer({ url });
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  error.textContent = '';
  if (!Shell) { error.textContent = 'Esta página solo funciona dentro de la app.'; return; }
  try {
    if (confirmed) { await save(confirmed); return; }
    setBusy(true, 'Comprobando…');
    const res = await Shell.checkServer({ url: input.value });
    if (res.url !== res.requested) {
      // Redirige a otra dirección: se usa esa (ahí viven la sesión y el chat), avisando antes.
      confirmed = res.url;
      notice.textContent = 'Se usará ' + res.url;
      notice.hidden = false;
      setBusy(false, 'Usar esta dirección');
      return;
    }
    await save(res.url);
  } catch (err) {
    confirmed = null;
    notice.hidden = true;
    error.textContent = err && err.message ? err.message : 'No se pudo conectar.';
    setBusy(false, 'Conectar');
  }
});
