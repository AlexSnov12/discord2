#!/usr/bin/env bash
# Compila las imágenes de Docker Compose de una en una y después levanta el stack.
#
# `docker compose up -d --build` compila todas las imágenes a la vez en una única
# sesión de BuildKit y a veces falla con
#   "session healthcheck failed ... only one connection allowed".
# Compilar servicio por servicio evita ese error (los servicios sin `build:` se
# omiten solos).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

mapfile -t SERVICES < <(docker compose config --services 2>/dev/null)
if [ "${#SERVICES[@]}" -eq 0 ]; then
  echo "No se pudieron listar los servicios de docker compose." >&2
  exit 1
fi

for service in "${SERVICES[@]}"; do
  echo "==> Compilando imagen: ${service}"
  docker compose build "${service}"
done

docker compose up -d
