param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
try {
    $name = 'Discord2.CaptureIdentity'
    $package = Get-AppxPackage -Name $name
    if ($Uninstall) {
        $package | ForEach-Object { Remove-AppxPackage -Package $_.PackageFullName }
        return
    }

    $msix = Join-Path $PSScriptRoot 'Discord2CaptureIdentity.msix'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($msix)
    try {
        $reader = [IO.StreamReader]::new($archive.GetEntry('AppxManifest.xml').Open())
        try { [xml]$manifest = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } finally {
        $archive.Dispose()
    }
    if ($package -and [version]$package.Version -eq [version]$manifest.Package.Identity.Version) {
        return
    }
    Add-AppxPackage -Path $msix -ExternalLocation $PSScriptRoot
} catch {
    Write-Warning "Windows capture identity could not be changed. The capture border may remain enabled. $_"
    exit 1
}
