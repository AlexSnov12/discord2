# Instrucciones para Claude

Lee y sigue todas las reglas y arquitectura definidas en `@AGENTS.md`.

Puntos clave:
- Trabaja siempre en una rama nueva (`git checkout -b ...`) antes de modificar código.
- Pregunta al usuario antes de cambios arquitectónicos o decisiones importantes.
- Usa el esfuerzo y modelo adecuado según la complejidad de la tarea.
- Para publicar/desplegar cambios usa `./publicar.sh` (Docker + AppImage) o `./rearmar.sh` (solo Docker); para versiones y subidas, `scripts/lanzar-version.sh`.
- Antes de hacer a mano una tarea repetitiva, mira los scripts de `AGENTS.md` («Scripts para tareas repetitivas»): `lanzar-version.sh`, `lanzar-windows.sh`, `revisar-rama.sh`, `estado-servidor.sh`, `recursos.sh`.
- Puedes coordinar trabajo sabiendo que el usuario también delega tareas a **Antigravity** sobre este mismo repositorio.
