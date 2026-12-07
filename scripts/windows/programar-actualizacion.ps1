<#
.SYNOPSIS
    Registra o elimina en el Programador de tareas de Windows la actualización periódica
    de Discord 2 dentro de WSL2 (ejecutando scripts/actualizar.sh).

.EXAMPLE
    .\programar-actualizacion.ps1 -Usuario alex
.EXAMPLE
    .\programar-actualizacion.ps1 -Distro Ubuntu -Usuario alex -Ruta "~/discord2" -IntervaloMinutos 15
.EXAMPLE
    .\programar-actualizacion.ps1 -Quitar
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
    [ValidateRange(1, 1440)]
    [int]$IntervaloMinutos = 15,

    [Parameter(ParameterSetName = 'Quitar', Mandatory = $true)]
    [switch]$Quitar
)

$ErrorActionPreference = "Stop"
$TaskName = "Discord2-Actualizar"

if ($Quitar) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-Host "La tarea '$TaskName' no existe."
        exit 0
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Tarea '$TaskName' eliminada correctamente."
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

# conhost.exe --headless evita que parpadee una ventana de consola cada vez que corre wsl.exe.
$WslArgs = "--headless wsl.exe -d $Distro -u $Usuario -- bash -lc `"$RutaBash/scripts/actualizar.sh`""
$Action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument $WslArgs

# Disparador al iniciar sesión + repetición indefinida cada N minutos.
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$RepetitionSource = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $IntervaloMinutos)
$Trigger.Repetition = $RepetitionSource.Repetition

# Solo cuando el usuario ha iniciado sesión (Docker Desktop corre en la sesión del usuario).
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

$Settings = New-ScheduledTaskSettingsSet `
    -Hidden `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description "Actualiza Discord 2 (git pull e imágenes de GHCR) dentro de WSL ($Distro)." `
    -Force | Out-Null

Write-Host "Tarea '$TaskName' registrada correctamente."
Write-Host "  Distro WSL : $Distro"
Write-Host "  Usuario    : $Usuario"
Write-Host "  Script     : $Ruta/scripts/actualizar.sh"
Write-Host "  Intervalo  : cada $IntervaloMinutos minutos (al iniciar sesión)"
Write-Host ""
Write-Host "Para probarla ahora:"
Write-Host "  Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "  Get-ScheduledTaskInfo -TaskName '$TaskName'"
Write-Host ""
Write-Host "Log de actualizaciones:"
Write-Host "  En WSL     : $Ruta/logs/actualizar.log"
Write-Host "  Desde PS   : wsl.exe -d $Distro -u $Usuario -- tail -n 50 $RutaBash/logs/actualizar.log"
Write-Host ""
Write-Host "Para eliminarla:"
Write-Host "  .\programar-actualizacion.ps1 -Quitar"
