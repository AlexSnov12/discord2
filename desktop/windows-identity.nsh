!macro customInstall
  IfFileExists "$INSTDIR\resources\bin\Discord2CaptureIdentity.msix" 0 +3
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\bin\register-capture-identity.ps1"'
    Pop $0
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    IfFileExists "$INSTDIR\resources\bin\register-capture-identity.ps1" 0 +3
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\bin\register-capture-identity.ps1" -Uninstall'
      Pop $0
  ${EndIf}
!macroend
