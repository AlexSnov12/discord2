#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

echo "Apagando Discord 2..."
docker compose down
