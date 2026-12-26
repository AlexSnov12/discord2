import { useEffect, useState } from 'react';

/**
 * Aviso en Ajustes › Perfil de que este servidor guarda registros técnicos de diagnóstico (utils/diagLog.ts) y
 * qué contienen. Solo se muestra si el servidor los tiene activados.
 */
export function DiagnosticsNotice() {
  const [days, setDays] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    fetch('/api/client-logs/config', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg: { enabled?: boolean; retentionDays?: number } | null) => {
        if (alive && cfg?.enabled) setDays(typeof cfg.retentionDays === 'number' ? cfg.retentionDays : 14);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  if (days === null) return null;
  return (
    <div className="settings-toggle-row">
      <div>
        <strong>Registros de diagnóstico</strong>
        <small>
          Este servidor guarda durante {days} días datos técnicos de las llamadas, la pantalla compartida y la conexión
          (calidad de red, tiempos y errores) para arreglar fallos. No incluyen mensajes, audio, vídeo, contraseñas ni
          tu dirección IP.
        </small>
      </div>
    </div>
  );
}
