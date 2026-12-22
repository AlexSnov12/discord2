// Primera pantalla: elegir el servidor. Shell.setServer comprueba que responde, lo guarda y recarga la app.
'use strict';
const Shell = window.Capacitor && window.Capacitor.Plugins ? window.Capacitor.Plugins.Shell : null;
const form = document.getElementById('form');
const input = document.getElementById('server');
const error = document.getElementById('error');
const go = document.getElementById('go');

if (Shell) {
  Shell.getServer().then((s) => {
    document.getElementById('version').textContent = 'Versión ' + s.version;
    if (s.url) input.value = s.url;
  });
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  error.textContent = '';
  if (!Shell) { error.textContent = 'Esta página solo funciona dentro de la app.'; return; }
  go.disabled = true;
  go.textContent = 'Conectando…';
  try {
    await Shell.setServer({ url: input.value });
    go.textContent = 'Abriendo…';
  } catch (err) {
    error.textContent = err && err.message ? err.message : 'No se pudo conectar.';
    go.disabled = false;
    go.textContent = 'Conectar';
  }
});
