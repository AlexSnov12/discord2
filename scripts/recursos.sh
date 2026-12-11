#!/usr/bin/env bash
# Foto del uso de recursos del PC: qué consume CPU, RAM, swap, GPU y E/S.
#   scripts/recursos.sh [N]   (N = procesos por lista, 12 por defecto)
set -uo pipefail
N="${1:-12}"
t() { printf '\n== %s\n' "$*"; }

t "Carga y memoria"
uptime; free -h
echo "Presión (avg10): cpu $(awk '/some/{print $2}' /proc/pressure/cpu) | mem $(awk '/full/{print $2}' /proc/pressure/memory) | io $(awk '/full/{print $2}' /proc/pressure/io)"

t "CPU (muestra de 2 s)"
top -b -n2 -d2 -o %CPU | awk '/^top/{c++} c==2' | sed -n "7,$((7 + N))p"

t "RAM (RSS)"
ps -eo pid,rss,comm --sort=-rss | awk -v n="$N" 'NR==1{print; next} NR<=n+1{printf "%7d %7.0f MB  %s\n", $1, $2/1024, $3}'

t "Swap por proceso"
for f in /proc/[0-9]*/status; do
  awk '/^Name/{n=$2}/^Pid/{p=$2}/^VmSwap/{if($2>51200)printf "%7.0f MB  %s (%s)\n", $2/1024, n, p}' "$f" 2>/dev/null
done | sort -rn | head -"$N"

t "GPU"
for c in /sys/class/drm/card*/device; do
  [ -e "$c/gpu_busy_percent" ] || continue
  echo "$c: ocupada $(cat "$c/gpu_busy_percent") %, VRAM $(( $(cat "$c/mem_info_vram_used") / 1048576 )) / $(( $(cat "$c/mem_info_vram_total") / 1048576 )) MB"
done
command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv

t "Temperaturas"
sensors 2>/dev/null | grep -iE 'tctl|package|edge|junction' || echo "(sensors no disponible)"

t "Contenedores Docker"
docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' 2>/dev/null | sort -k2 -rn | column -t -s $'\t'
