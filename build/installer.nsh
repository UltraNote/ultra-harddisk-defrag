!ifndef BUILD_UNINSTALLER
!define DEFRAG_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
Var legacyDefragDir

!macro customInit
  ReadRegStr $legacyDefragDir HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
!macroend

!macro customInstall
  ${if} $legacyDefragDir != ""
    ReadRegStr $0 HKCU "${DEFRAG_RUN_KEY}" "${APP_ID}"
    ${if} $0 == '$\"$legacyDefragDir\Ultra Harddisk Defrag.exe$\"'
      # Keep the existing StartupApproved status by changing only the command.
      WriteRegStr HKCU "${DEFRAG_RUN_KEY}" "${APP_ID}" '$\"$appExe$\"'
    ${endif}
  ${endif}
!macroend
!endif
