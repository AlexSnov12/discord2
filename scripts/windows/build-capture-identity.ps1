param(
    [Parameter(Mandatory)][string]$BinDir,
    [Parameter(Mandatory)][string]$Version,
    [Parameter(Mandatory)][string]$CertificatePath,
    [Parameter(Mandatory)][securestring]$CertificatePassword
)

$ErrorActionPreference = 'Stop'
$BinDir = (Resolve-Path -LiteralPath $BinDir).Path
$sidecar = Join-Path $BinDir 'discord2-native-client.exe'
$packagePath = Join-Path $BinDir 'Discord2CaptureIdentity.msix'
$name = 'Discord2.CaptureIdentity'
$appId = 'Capture'
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Expected a three-part release version." }
$pfx = Get-PfxData -FilePath $CertificatePath -Password $CertificatePassword
$leaf = @($pfx.EndEntityCertificates)
if ($leaf.Count -ne 1) { throw 'Expected exactly one signing certificate in the PFX.' }
$publisher = [Security.SecurityElement]::Escape($leaf[0].Subject)

$sdkRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$sdk = Get-ChildItem -LiteralPath $sdkRoot -Directory |
    Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'x64\MakeAppx.exe') } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$sdk) { throw 'Windows SDK MakeAppx.exe was not found.' }
$tools = Join-Path $sdk.FullName 'x64'
$stage = Join-Path ([IO.Path]::GetTempPath()) ('discord2-capture-identity-' + [guid]::NewGuid())
$packageDir = Join-Path $stage 'package'
New-Item -ItemType Directory -Path $packageDir | Out-Null
$packageManifest = Join-Path $packageDir 'AppxManifest.xml'
$exeManifest = Join-Path $stage 'sidecar.manifest'
@"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
    xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
    xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
    xmlns:uap11="http://schemas.microsoft.com/appx/manifest/uap/windows10/11"
    xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
    IgnorableNamespaces="uap uap10 uap11 rescap">
  <Identity Name="$name" Publisher="$publisher" Version="$Version.0" ProcessorArchitecture="neutral" />
  <Properties>
    <DisplayName>Discord 2</DisplayName>
    <PublisherDisplayName>Discord 2</PublisherDisplayName>
    <Logo>capture.png</Logo>
    <uap10:AllowExternalContent>true</uap10:AllowExternalContent>
  </Properties>
  <Resources><Resource Language="es" /></Resources>
  <Dependencies><TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.22000.0" MaxVersionTested="10.0.26100.0" /></Dependencies>
  <Applications>
    <Application Id="$appId" Executable="discord2-native-client.exe" uap10:TrustLevel="mediumIL" uap10:RuntimeBehavior="win32App">
      <uap:VisualElements AppListEntry="none" DisplayName="Discord 2" Description="Captura de pantalla de Discord 2"
          BackgroundColor="transparent" Square150x150Logo="capture.png" Square44x44Logo="capture.png" />
    </Application>
  </Applications>
  <Capabilities>
    <rescap:Capability Name="runFullTrust" />
    <rescap:Capability Name="unvirtualizedResources" />
    <uap11:Capability Name="graphicsCaptureWithoutBorder" />
  </Capabilities>
</Package>
"@ | Set-Content -LiteralPath $packageManifest -Encoding UTF8
@"
<?xml version="1.0" encoding="utf-8"?>
<assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1">
  <assemblyIdentity name="discord2-native-client" version="1.0.0.0" />
  <msix xmlns="urn:schemas-microsoft-com:msix.v1" publisher="$publisher" packageName="$name" applicationId="$appId" />
</assembly>
"@ | Set-Content -LiteralPath $exeManifest -Encoding UTF8
Copy-Item -LiteralPath (Join-Path $PSScriptRoot '..\..\desktop\icons\256x256.png') -Destination (Join-Path $packageDir 'capture.png')

# Import the one certificate temporarily for signing by thumbprint, keeping its
# password out of native command lines.
$certPath = "Cert:\CurrentUser\My\$($leaf[0].Thumbprint)"
$alreadyInstalled = Test-Path -LiteralPath $certPath
try {
    if (!$alreadyInstalled) {
        Import-PfxCertificate -FilePath $CertificatePath -Password $CertificatePassword -CertStoreLocation Cert:\CurrentUser\My | Out-Null
    }
    & (Join-Path $tools 'MakeAppx.exe') pack /o /nv /d $packageDir /p $packagePath
    if ($LASTEXITCODE -ne 0) { throw 'MakeAppx could not create the identity package.' }
    & (Join-Path $tools 'SignTool.exe') sign /fd SHA256 /sha1 $leaf[0].Thumbprint $packagePath
    if ($LASTEXITCODE -ne 0) { throw 'SignTool could not sign the identity package.' }
    & (Join-Path $tools 'mt.exe') -nologo -manifest $exeManifest "-outputresource:$sidecar;#1"
    if ($LASTEXITCODE -ne 0) { throw 'Could not embed package identity in the media engine.' }
    & (Join-Path $tools 'SignTool.exe') sign /fd SHA256 /sha1 $leaf[0].Thumbprint $sidecar
    if ($LASTEXITCODE -ne 0) { throw 'SignTool could not sign the media engine.' }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'register-capture-identity.ps1') -Destination $BinDir
} finally {
    if (!$alreadyInstalled -and (Test-Path -LiteralPath $certPath)) {
        Remove-Item -LiteralPath $certPath
    }
    $resolvedStage = Get-Item -LiteralPath $stage
    if ($resolvedStage.Parent.FullName -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
        $resolvedStage.Name -match '^discord2-capture-identity-[0-9a-f-]{36}$' -and !$resolvedStage.LinkType) {
        Remove-Item -LiteralPath $resolvedStage.FullName -Recurse -Force
    }
}
