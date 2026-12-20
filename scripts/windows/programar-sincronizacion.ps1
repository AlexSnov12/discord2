<#
.SYNOPSIS
    Registra o elimina en el Programador de tareas de Windows las dos tareas de la sincronización
    de estado de Discord 2 entre Windows y Fedora (scripts/sincronizar-estado.sh, dentro de WSL2):

      Discord2-Iniciar       Al iniciar sesión: espera a Docker Desktop, restaura el estado del
                             disco compartido si Fedora lo dejó más nuevo y levanta el stack
                             (scripts/esperar-docker-e-iniciar.sh -> scripts/iniciar.sh).
      Discord2-GuardarEstado Cada 5 minutos: copia en caliente del estado al disco compartido
                             (sincronizar-estado.sh guardar --si-corre).
      Discord2-VigilanteApagado
                             Al iniciar sesión: arranca vigilante-apagado.ps1 (copiado a
                             %USERPROFILE%\.discord2), que retiene el apagado/reinicio de Windows
                             hasta hacer un último 'sincronizar-estado.sh guardar'.

    Si el apagado se fuerza ("Apagar de todos modos", corte de luz), se pierden como mucho los
    últimos 5 minutos en la copia común (no en el propio Windows). Si en ese tiempo solo hubo
    ruido (sesiones, marcas de leído), el siguiente arranque lo resuelve solo, sin conflicto.

.EXAMPLE
    .\programar-sincronizacion.ps1 -Usuario alex
.EXAMPLE
    .\programar-sincronizacion.ps1 -Distro Ubuntu -Usuario alex -Ruta "~/discord2" -IntervaloMinutos 5
.EXAMPLE
    .\programar-sincronizacion.ps1 -Quitar
#>

[CmdletBinding(DefaultParameterSetName = 'Instalar')]
param(
    [Parameter(ParameterSetName = 'Instalar')]
    [string]$Distro = "Ubuntu",

    [Parameter(ParameterSetName = 'Instalar', Mandatory = $true)]
    [string]$Usuario,

    [Parameter(ParameterSetName = 'Instalar')]
    [string]$Ruta = "~/discord2",

    [Parameter(ParameterSetName = 'Instalar')]
    [ValidateRange(1, 60)]
    [int]$IntervaloMinutos = 5,

    [Parameter(ParameterSetName = 'Quitar', Mandatory = $true)]
    [switch]$Quitar
)

$ErrorActionPreference = "Stop"
$TaskIniciar = "Discord2-Iniciar"
$TaskGuardar = "Discord2-GuardarEstado"
$TaskVigilante = "Discord2-VigilanteApagado"
$VigilanteDir = Join-Path $env:USERPROFILE ".discord2"
$VigilanteCopia = Join-Path $VigilanteDir "vigilante-apagado.ps1"

if ($Quitar) {
    foreach ($name in @($TaskIniciar, $TaskGuardar, $TaskVigilante)) {
        $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if ($null -eq $existing) {
            Write-Host "La tarea '$name' no existe."
        } else {
            if ($name -eq $TaskVigilante) { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue }
            Unregister-ScheduledTask -TaskName $name -Confirm:$false
            Write-Host "Tarea '$name' eliminada."
        }
    }
    exit 0
}

# Dentro de comillas dobles en bash, '~' no se expande; lo convertimos a '$HOME'.
if ($Ruta -eq "~") {
    $RutaBash = '$HOME'
} elseif ($Ruta.StartsWith("~/")) {
    $RutaBash = '$HOME/' + $Ruta.Substring(2)
} else {
    $RutaBash = $Ruta
}

function New-WslAction([string]$BashCommand) {
    # conhost.exe --headless evita que parpadee una ventana de consola cada vez que corre wsl.exe.
    $wslArgs = "--headless wsl.exe -d $Distro -u $Usuario -- bash -lc `"$BashCommand`""
    return New-ScheduledTaskAction -Execute "conhost.exe" -Argument $wslArgs
}

# Solo cuando el usuario ha iniciado sesión (Docker Desktop corre en la sesión del usuario).
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

# --- Discord2-Iniciar: al iniciar sesión ---
$ActionIniciar = New-WslAction "$RutaBash/scripts/esperar-docker-e-iniciar.sh 15"
$TriggerIniciar = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$SettingsIniciar = New-ScheduledTaskSettingsSet `
    -Hidden `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

Register-ScheduledTask `
    -TaskName $TaskIniciar `
    -Action $ActionIniciar `
    -Trigger $TriggerIniciar `
    -Principal $Principal `
    -Settings $SettingsIniciar `
    -Description "Discord 2: espera a Docker Desktop, restaura el estado del disco compartido si toca y levanta el stack (WSL $Distro)." `
    -Force | Out-Null

# --- Discord2-GuardarEstado: cada N minutos ---
# Un único disparador "una vez, repetir cada N min sin fin": sigue repitiendo tras reiniciar y no
# hace falta volver a iniciar sesión (con uno de inicio de sesión + repetición, la repetición solo
# empieza en el siguiente inicio de sesión; con los dos a la vez guardaba dos veces cada N min).
$ActionGuardar = New-WslAction "$RutaBash/scripts/sincronizar-estado.sh guardar --si-corre"
$TriggerGuardar = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervaloMinutos)
$SettingsGuardar = New-ScheduledTaskSettingsSet `
    -Hidden `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable

Register-ScheduledTask `
    -TaskName $TaskGuardar `
    -Action $ActionGuardar `
    -Trigger $TriggerGuardar `
    -Principal $Principal `
    -Settings $SettingsGuardar `
    -Description "Discord 2: copia del estado al disco compartido cada $IntervaloMinutos min (WSL $Distro)." `
    -Force | Out-Null

# --- Discord2-VigilanteApagado: al iniciar sesión, se queda vigilando el apagado ---
# Se copia fuera de WSL: al iniciar sesión, leerlo de \\wsl.localhost obligaría a esperar a WSL.
# Va en %USERPROFILE%\.discord2 y no en %LOCALAPPDATA%: si este script se ejecuta desde una app
# empaquetada (MSIX, p. ej. una terminal integrada), Windows redirige sus escrituras en AppData a un
# almacén privado de la app y la tarea no vería la copia.
New-Item -ItemType Directory -Force -Path $VigilanteDir | Out-Null
Copy-Item -Force (Join-Path $PSScriptRoot "vigilante-apagado.ps1") $VigilanteCopia
$vigArgs = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$VigilanteCopia`" -Distro $Distro -Usuario $Usuario -Ruta `"$Ruta`""
$ActionVigilante = New-ScheduledTaskAction -Execute "conhost.exe" -Argument $vigArgs
$TriggerVigilante = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$SettingsVigilante = New-ScheduledTaskSettingsSet `
    -Hidden `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

Register-ScheduledTask `
    -TaskName $TaskVigilante `
    -Action $ActionVigilante `
    -Trigger $TriggerVigilante `
    -Principal $Principal `
    -Settings $SettingsVigilante `
    -Description "Discord 2: al apagar o reiniciar Windows, retiene el apagado hasta guardar el estado en el disco compartido (WSL $Distro)." `
    -Force | Out-Null
# Arrancarlo ya (si no, hasta el próximo inicio de sesión no vigila).
Start-ScheduledTask -TaskName $TaskVigilante

Write-Host "Tareas registradas:"
Write-Host "  $TaskIniciar       : al iniciar sesión -> $Ruta/scripts/esperar-docker-e-iniciar.sh"
Write-Host "  $TaskGuardar : cada $IntervaloMinutos min -> $Ruta/scripts/sincronizar-estado.sh guardar --si-corre"
Write-Host "  $TaskVigilante : al apagar/reiniciar -> $Ruta/scripts/sincronizar-estado.sh guardar"
Write-Host "                              (registro: $VigilanteDir\vigilante-apagado.log)"
Write-Host "  Distro WSL / usuario: $Distro / $Usuario"
Write-Host ""
Write-Host "Probar ahora:"
Write-Host "  Start-ScheduledTask -TaskName '$TaskGuardar'"
Write-Host "  wsl.exe -d $Distro -u $Usuario -- bash -lc `"$RutaBash/scripts/sincronizar-estado.sh estado`""
Write-Host ""
Write-Host "Logs (en WSL): $Ruta/logs/sincronizar.log y $Ruta/logs/iniciar.log"
Write-Host ""
Write-Host "Para eliminarlas:"
Write-Host "  .\programar-sincronizacion.ps1 -Quitar"
