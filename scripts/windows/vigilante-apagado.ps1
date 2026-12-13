<#
.SYNOPSIS
    Vigilante de apagado de Discord 2 en Windows: guarda el estado del servidor en el disco
    compartido ANTES de que Windows apague, reinicie o cierre la sesión.

.DESCRIPTION
    Lo arranca al iniciar sesión la tarea "Discord2-VigilanteApagado" (ver
    programar-sincronizacion.ps1). Crea una ventana invisible que recibe WM_QUERYENDSESSION, el
    aviso que Windows manda a las aplicaciones antes de apagar. Al recibirlo:

      1. Retiene el apagado con el motivo "Discord 2: guardando el estado del servidor..."
         (ShutdownBlockReasonCreate). Si tarda más de unos segundos, Windows muestra ese texto en la
         pantalla de apagado; "Apagar de todos modos" lo corta (y entonces no se guarda, como antes).
      2. Ejecuta en WSL 'scripts/sincronizar-estado.sh guardar' y espera a que termine (máx. 4 min).
      3. Quita la retención y deja seguir el apagado.

    SetProcessShutdownParameters(0x3FF) hace que Windows avise a este proceso ANTES que al resto
    de aplicaciones (Docker Desktop incluido), así Docker y el backend siguen vivos mientras se
    guarda. El registro queda en %LOCALAPPDATA%\Discord2\vigilante-apagado.log.

.EXAMPLE
    .\vigilante-apagado.ps1 -Distro Ubuntu -Usuario alex -Ruta "~/discord2"
#>
param(
    [string]$Distro = "Ubuntu",
    [Parameter(Mandatory = $true)][string]$Usuario,
    [string]$Ruta = "~/discord2",
    [ValidateRange(30, 900)][int]$TimeoutSegundos = 240
)

$ErrorActionPreference = "Stop"

# Dentro de comillas dobles en bash, '~' no se expande; lo convertimos a '$HOME'.
if ($Ruta -eq "~") { $RutaBash = '$HOME' }
elseif ($Ruta.StartsWith("~/")) { $RutaBash = '$HOME/' + $Ruta.Substring(2) }
else { $RutaBash = $Ruta }

$LogDir = Join-Path $env:LOCALAPPDATA "Discord2"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$LogFile = Join-Path $LogDir "vigilante-apagado.log"
if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Move-Item -Force $LogFile "$LogFile.1" }

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class Discord2Vigilante : Form
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool ShutdownBlockReasonCreate(IntPtr hWnd, string reason);
    [DllImport("user32.dll")]
    static extern bool ShutdownBlockReasonDestroy(IntPtr hWnd);
    [DllImport("kernel32.dll")]
    static extern bool SetProcessShutdownParameters(uint level, uint flags);

    const int WM_QUERYENDSESSION = 0x11;
    const int WM_ENDSESSION = 0x16;

    readonly string distro, usuario, comando, logFile;
    readonly int timeoutMs;
    bool guardado;

    public Discord2Vigilante(string distro, string usuario, string comando, string logFile, int timeoutSeg)
    {
        this.distro = distro; this.usuario = usuario; this.comando = comando;
        this.logFile = logFile; this.timeoutMs = timeoutSeg * 1000;
        Text = "Discord 2 - guardado al apagar";
        ShowInTaskbar = false;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Location = new System.Drawing.Point(-32000, -32000);
        Size = new System.Drawing.Size(1, 1);
        Opacity = 0;
        // Primeros en recibir el aviso de apagado (0x3FF es el nivel más alto para aplicaciones).
        bool ok = SetProcessShutdownParameters(0x3FF, 0);
        Log("Vigilante iniciado (pid " + Process.GetCurrentProcess().Id + ", prioridad de apagado " + (ok ? "0x3FF" : "NO cambiada") + ").");
    }

    void Log(string msg)
    {
        try { File.AppendAllText(logFile, DateTime.Now.ToString("yyyy-MM-ddTHH:mm:sszzz") + " " + msg + Environment.NewLine, Encoding.UTF8); }
        catch { }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_QUERYENDSESSION)
        {
            if (!guardado)
            {
                guardado = true;
                ShutdownBlockReasonCreate(Handle, "Discord 2: guardando el estado del servidor...");
                try { Guardar(); }
                catch (Exception e) { Log("ERROR: " + e.Message); }
                finally { ShutdownBlockReasonDestroy(Handle); }
            }
            m.Result = (IntPtr)1; // dejar seguir
            return;
        }
        if (m.Msg == WM_ENDSESSION && m.WParam == IntPtr.Zero)
        {
            // Apagado cancelado (por otra aplicación o por el usuario): volver a guardar la próxima vez.
            guardado = false;
            Log("Apagado cancelado; el vigilante sigue activo.");
        }
        base.WndProc(ref m);
    }

    void Guardar()
    {
        Log("Windows va a apagar/reiniciar/cerrar sesión: guardando el estado...");
        var sw = Stopwatch.StartNew();
        var psi = new ProcessStartInfo("wsl.exe", "-d " + distro + " -u " + usuario + " -- bash -lc \"" + comando + "\"");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;
        var salida = new StringBuilder();
        using (var p = new Process())
        {
            p.StartInfo = psi;
            p.OutputDataReceived += (s, e) => { if (e.Data != null) lock (salida) salida.AppendLine(e.Data); };
            p.ErrorDataReceived += (s, e) => { if (e.Data != null) lock (salida) salida.AppendLine(e.Data); };
            p.Start();
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            if (!p.WaitForExit(timeoutMs))
            {
                Log("ERROR: el guardado no terminó en " + (timeoutMs / 1000) + " s; se deja seguir el apagado.");
                try { p.Kill(); } catch { }
                return;
            }
            p.WaitForExit();
            string res = p.ExitCode == 0 ? "OK" : p.ExitCode == 3 ? "CONFLICTO (no se pisó la copia)" : "ERROR (código " + p.ExitCode + ")";
            Log("Guardado terminado en " + sw.Elapsed.TotalSeconds.ToString("0.0") + " s: " + res);
            string texto;
            lock (salida) texto = salida.ToString().TrimEnd();
            if (texto.Length > 0)
                foreach (var l in texto.Split('\n')) Log("  " + l.TrimEnd('\r'));
        }
    }
}
'@

$mutex = New-Object System.Threading.Mutex($false, "Local\Discord2-VigilanteApagado")
if (-not $mutex.WaitOne(0)) {
    Add-Content -Path $LogFile -Encoding UTF8 -Value "$(Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz') Ya hay un vigilante en marcha; saliendo."
    exit 0
}
try {
    $comando = "$RutaBash/scripts/sincronizar-estado.sh guardar"
    [System.Windows.Forms.Application]::Run((New-Object Discord2Vigilante($Distro, $Usuario, $comando, $LogFile, $TimeoutSegundos)))
} finally {
    $mutex.ReleaseMutex()
}
