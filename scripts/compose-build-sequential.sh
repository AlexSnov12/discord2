#!/usr/bin/env bash
# Compila las imágenes de Docker Compose de una en una y después levanta el stack
# (salvo que se pase --no-up, en cuyo caso solo compila).
#
# `docker compose up -d --build` compila todas las imágenes a la vez en una única
# sesión de BuildKit y a veces falla con
#   "session healthcheck failed ... only one connection allowed".
# Compilar servicio por servicio evita ese error (los servicios sin `build:` se
# omiten solos).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

NO_UP=0
for arg in "$@"; do
  case "${arg}" in
    --no-up) NO_UP=1 ;;
    *) echo "Opción desconocida: ${arg}" >&2; exit 2 ;;
  esac
done

export DISCORD2_TAG=latest

mapfile -t SERVICES < <(docker compose config --services 2>/dev/null)
if [ "${#SERVICES[@]}" -eq 0 ]; then
  echo "No se pudieron listar los servicios de docker compose." >&2
  exit 1
fi

for service in "${SERVICES[@]}"; do
  echo "==> Compilando imagen: ${service}"
  docker compose build "${service}"
done

if [ "${NO_UP}" -eq 0 ]; then
  docker compose up -d
fi
