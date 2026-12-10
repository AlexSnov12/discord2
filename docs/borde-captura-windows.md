# Borde de captura en Windows

En Windows 11 el motor nativo inicia la captura de un monitor o de una ventana con
el indicador del sistema. Solicita a Windows el permiso de captura sin borde.
Con permiso, cambia la propiedad de la sesión activa al cumplirse tres segundos.
Si la persona concede el permiso después, el borde se quita en ese momento.
Mientras Windows mantiene el permiso denegado o indisponible, la transmisión
continúa con el borde.

## Compilar el instalador

El flujo manual de Windows puede generar un paquete de identidad MSIX con
ubicación externa. NSIS registra ese paquete para el usuario y lo elimina en
una desinstalación. El motor asociado declara `graphicsCaptureWithoutBorder`.

En GitHub Actions, configurar `WINDOWS_CAPTURE_IDENTITY_PFX_BASE64` y
`WINDOWS_CAPTURE_IDENTITY_PFX_PASSWORD` con el PFX de firma de código y su
contraseña. Windows debe confiar en el certificado. Conservar el mismo
nombre de editor del certificado en las actualizaciones. El instalador
compilado sin el certificado conserva el indicador de Windows.

En una compilación local se puede usar `scripts/windows/build-capture-identity.ps1`
tras copiar el motor a `desktop/binaries` y antes de generar el instalador NSIS.
El script recibe `-BinDir`, `-Version`, `-CertificatePath` y
`-CertificatePassword` (un `SecureString`). La guía de Microsoft explica
la firma del [paquete de identidad con ubicación externa](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/grant-identity-to-nonpackaged-apps).

## Verificar con dos participantes

1. Instalar desde NSIS en Windows 11. Confirmar que
   `Get-AppxPackage -Name Discord2.CaptureIdentity` devuelve el paquete.
2. Compartir una ventana, aceptar el permiso y comprobar que el borde desaparece.
   Detener y volver a compartir. Con el permiso guardado, cronometrar los tres segundos
   desde el inicio de la captura. El receptor debe seguir viendo movimiento en la
   misma pista y oyendo el audio que se haya habilitado.
3. Repetir con un monitor. Denegar el permiso desde Windows y repetir para
   comprobar que el borde sigue visible durante toda la transmisión.
4. Detener antes de tres segundos y volver a compartir. Cada sesión debe tener
   su propio plazo. Actualizar mediante NSIS y verificar que el paquete conserva
   su identidad. Desinstalar y comprobar que desaparece el paquete.
