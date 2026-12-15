# Instalador de Discord 2 para autoalojarlo en Windows (Docker Desktop). Equivalente a ./instalar.sh.
# Doble clic en instalar.cmd, o desde PowerShell:  .\instalar.ps1 [opciones]
#
#   -Respuestas ARCHIVO.json   sin navegador: toma las respuestas de un JSON (ver docs\autoalojar.md)
#   -SoloConfigurar            escribe el .env y no arranca nada
#   -SoloArrancar              no abre el asistente: usa el .env que ya hay
#   -Puerto N                  puerto local del asistente (por defecto 8099)
# Guía completa: docs\autoalojar.md
[CmdletBinding()]
param(
  [string]$Respuestas = '',
  [switch]$SoloConfigurar,
  [switch]$SoloArrancar,
  [int]$Puerto = 8099
)
# Continue: los errores de docker se comprueban por su código de salida (en PowerShell 5.1, con Stop,
# una línea en stderr de un programa externo redirigida con 2>&1 se convierte en excepción).
$ErrorActionPreference = 'Continue'
$Raiz = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Raiz

function Paso($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor White }
function Bien($t) { Write-Host '  OK  ' -ForegroundColor Green -NoNewline; Write-Host $t }
function Aviso($t) { Write-Host '  !!  ' -ForegroundColor Yellow -NoNewline; Write-Host $t }
function Fallo($t) { Write-Host '  ERROR ' -ForegroundColor Red -NoNewline; Write-Host $t; exit 1 }

# Valor de una clave del .env (la última, sin comillas).
function EnvValor($clave) {
  if (-not (Test-Path .env)) { return '' }
  $linea = Get-Content .env | Where-Object { $_ -match "^$clave=" } | Select-Object -Last 1
  if (-not $linea) { return '' }
  return ($linea -replace "^$clave=", '').Trim('"', "'")
}

# Ejecuta docker sin que PowerShell convierta su stderr en excepción; devuelve el código de salida.
# (Su salida va directa a la consola: así la función solo devuelve el código.)
function DockerRc {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & docker.exe @args | Out-Host; return $LASTEXITCODE } finally { $ErrorActionPreference = $prev }
}

# ------------------------------------------------------------------ Docker
Paso 'Docker'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Fallo 'No está Docker. Instala Docker Desktop (https://www.docker.com/products/docker-desktop/), ábrelo y vuelve a ejecutar el instalador.'
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Fallo 'Docker no responde. Abre Docker Desktop y espera a que diga «Engine running».' }
Bien ("Docker " + (docker version --format '{{.Server.Version}}' 2>$null))
$composeV = (docker compose version --short 2>$null)
if (-not $composeV) { Fallo 'Falta Docker Compose v2 (viene con Docker Desktop: actualízalo).' }
$partes = $composeV.TrimStart('v').Split('.')
if ([int]$partes[0] -lt 2 -or ([int]$partes[0] -eq 2 -and [int]$partes[1] -lt 24)) {
  Fallo "Docker Compose $composeV es antiguo: hace falta 2.24 o superior (actualiza Docker Desktop)."
}
Bien "Docker Compose $composeV"

# ------------------------------------------------------------------ Asistente
if (-not $SoloArrancar) {
  if ((Test-Path .env) -and (EnvValor 'DISCORD2_AUTOALOJADO') -ne '1') {
    Aviso 'Ya hay un .env que no creó el asistente. Se guardará una copia (.env.antes-...) y se conservarán sus secretos.'
    if (-not $Respuestas) {
      $r = Read-Host '  ¿Continuar? [s/N]'
      if ($r -notmatch '^(s|si|sí|y)$') { Write-Host '  Sin cambios.'; exit 0 }
    }
  }
  $run = @('run', '--rm', '-i', '-v', "${Raiz}:/repo", '-w', '/repo', '-e', 'ASISTENTE_SO=windows')
  if ($Respuestas) {
    Paso 'Configuración (sin navegador)'
    if (-not (Test-Path $Respuestas)) { Fallo "No existe $Respuestas." }
    $abs = (Resolve-Path $Respuestas).Path
    $code = DockerRc @run -v "${abs}:/respuestas.json:ro" node:22-alpine node infra/autoalojado/asistente/servidor.mjs --respuestas /respuestas.json --comprobar
    if ($code -ne 0) { Fallo 'No se escribió el .env.' }
  } else {
    Paso 'Asistente'
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    $url = "http://127.0.0.1:${Puerto}/?t=$token"
    $null = DockerRc pull -q node:22-alpine
    Write-Host '  Se abre el navegador. Si no, abre esta dirección:'
    Write-Host ''
    Write-Host "    $url" -ForegroundColor White
    Write-Host ''
    Write-Host '  Ctrl+C cancela.'
    Start-Job -ScriptBlock { param($u) Start-Sleep 2; Start-Process $u } -ArgumentList $url | Out-Null
    $code = DockerRc @run --name discord2-asistente -p "127.0.0.1:${Puerto}:8099" -e "ASISTENTE_TOKEN=$token" node:22-alpine node infra/autoalojado/asistente/servidor.mjs
    if ($code -eq 3 -or $code -eq 130 -or $code -eq 137 -or $code -eq 143) { Write-Host '  Instalación cancelada: no se ha cambiado nada.'; exit 0 }
    if ($code -ne 0) { Fallo "El asistente terminó con error ($code)." }
    Bien '.env guardado'
  }
}

if (-not (Test-Path .env)) { Fallo 'No hay .env: ejecuta el instalador sin -SoloArrancar.' }
if ($SoloConfigurar) { Write-Host ''; Write-Host 'Configuración lista. Arranca con: .\instalar.ps1 -SoloArrancar'; exit 0 }

# ------------------------------------------------------------------ Carpetas
Paso 'Carpetas de datos'
foreach ($clave in 'FILES_HOST_DIR', 'BACKUP_HOST_DIR', 'RELEASES_DIR') {
  $dir = EnvValor $clave
  if (-not $dir) { continue }
  if (-not [System.IO.Path]::IsPathRooted($dir)) { $dir = Join-Path $Raiz ($dir -replace '^\./', '') }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Bien "${clave}: $dir"
}

# ------------------------------------------------------------------ Puertos
Paso 'Puertos'
$enMarcha = docker compose ps -q 2>$null
if ($enMarcha) {
  Bien 'El servidor ya está en marcha: se actualizará con la nueva configuración.'
} else {
  $pH = EnvValor 'AIRVPN_PORT_HTTPS'; $pL = EnvValor 'AIRVPN_PORT_LIVEKIT'; $pN = EnvValor 'AIRVPN_PORT_NEKO'
  $pub = @('-p', "${pH}:1/tcp", '-p', "${pL}:2/udp", '-p', "${pL}:2/tcp")
  $neko = (",$(EnvValor 'COMPOSE_PROFILES'),") -like '*,neko,*'
  if ($neko) { $pub += @('-p', "${pN}:3/udp", '-p', "${pN}:3/tcp") }
  if ((EnvValor 'TLS_MODE') -eq 'http') { $pub += @('-p', '80:4/tcp') }
  $code = DockerRc run --rm @pub alpine:3.22 true
  if ($code -ne 0) { Fallo 'Algún puerto ya está ocupado en este equipo (mira el mensaje de arriba). Cierra lo que lo usa o elige otro con el instalador.' }
  Bien 'Puertos libres'
}

# ------------------------------------------------------------------ Arranque
Paso 'Descargando imágenes'
if ((DockerRc compose pull --quiet) -ne 0) { Fallo 'No se pudieron descargar las imágenes. Revisa la conexión.' }
Bien 'Imágenes al día'
Paso 'Arrancando'
if ((DockerRc compose up -d --remove-orphans) -ne 0) { Fallo 'docker compose up falló (mira el mensaje de arriba).' }
Bien 'Contenedores en marcha'

# ------------------------------------------------------------------ Comprobación
$dominio = EnvValor 'SITE_DOMAIN'; $pH = EnvValor 'AIRVPN_PORT_HTTPS'
$urlPub = if ($pH -eq '443') { "https://$dominio" } else { "https://${dominio}:$pH" }
Paso 'Esperando al servidor'
$listo = $false
for ($i = 0; $i -lt 60; $i++) {
  # curl.exe viene con Windows 10/11; -k porque el certificado puede no estar listo todavía.
  & curl.exe -ksf --max-time 4 --resolve "${dominio}:${pH}:127.0.0.1" "https://${dominio}:${pH}/api/health" *> $null
  if ($LASTEXITCODE -eq 0) { $listo = $true; break }
  Start-Sleep 3
}
if ($listo) { Bien "Responde en $urlPub" } else { Aviso 'Aún no responde por HTTPS (puede estar sacando el certificado). Mira: docker compose logs -f caddy backend' }

Write-Host ''
Write-Host 'Servidor listo.' -ForegroundColor White
Write-Host "  Dirección:             $urlPub"
Write-Host "  Código de invitación:  $(EnvValor 'SERVER_INVITE_CODE')"
Write-Host "  Administrador:         $(EnvValor 'ADMIN_USERNAME') (regístrate con ese nombre y el código)"
Write-Host ''
Write-Host '  Estado:      docker compose ps'
Write-Host '  Registros:   docker compose logs -f'
Write-Host '  Actualizar:  git pull  y luego  .\instalar.ps1 -SoloArrancar'
Write-Host '  Cambiar la configuración: .\instalar.ps1'
