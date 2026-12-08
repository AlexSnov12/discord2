<#
.SYNOPSIS
    Registra o elimina en el Programador de tareas de Windows las dos tareas de la sincronización
    de estado de Discord 2 entre Windows y Fedora (scripts/sincronizar-estado.sh, dentro de WSL2):

      Discord2-Iniciar       Al iniciar sesión: espera a Docker Desktop, restaura el estado del
                             disco compartido si Fedora lo dejó más nuevo y levanta el stack
                             (scripts/esperar-docker-e-iniciar.sh -> iniciar.sh).
      Discord2-GuardarEstado Cada 5 minutos: copia en caliente del estado al disco compartido
                             (sincronizar-estado.sh guardar --si-corre).

    En WSL no hay un gancho de apagado fiable: si Windows se apaga, se pierden como mucho los
    últimos 5 minutos de cambios en la copia común (no en el propio Windows).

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

if ($Quitar) {
    foreach ($name in @($TaskIniciar, $TaskGuardar)) {
        $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if ($null -eq $existing) {
            Write-Host "La tarea '$name' no existe."
        } else {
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

# --- Discord2-GuardarEstado: cada N minutos desde el inicio de sesión ---
$ActionGuardar = New-WslAction "$RutaBash/scripts/sincronizar-estado.sh guardar --si-corre"
$TriggerGuardar = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$RepetitionSource = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $IntervaloMinutos)
$TriggerGuardar.Repetition = $RepetitionSource.Repetition
$TriggerGuardar.Delay = "PT5M"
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

Write-Host "Tareas registradas:"
Write-Host "  $TaskIniciar       : al iniciar sesión -> $Ruta/scripts/esperar-docker-e-iniciar.sh"
Write-Host "  $TaskGuardar : cada $IntervaloMinutos min -> $Ruta/scripts/sincronizar-estado.sh guardar --si-corre"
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
