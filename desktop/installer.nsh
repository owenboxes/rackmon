; Included by package.ts (nsis.include). An upgrade keeps the folder of the old install, so after a rename this moves the
; app to a folder of its new name and points the login start entry at the renamed exe. No product name is written here.
!ifndef BUILD_UNINSTALLER
  !define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
  ; The login entry of versions that had no app id of their own (desktop/background.ts).
  !define /ifndef LEGACY_LOGIN_NAME "electron.app.Electron"
  Var previousExe

  ; Runs after the old version was removed and before the new files are written, silent or not. It takes the place of the
  ; template's own check of the old uninstaller, so that check is repeated here.
  !macro customUnInstallCheck
    IfErrors 0 +3
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return
    ${if} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      SetErrorLevel 2
      Quit
    ${endif}
    ; $oldShortcutName is the name the installed version had; a first install has today's.
    ${if} $oldShortcutName != "${PRODUCT_FILENAME}"
      Push $0
      Push $1
      StrCpy $previousExe "$INSTDIR\$oldShortcutName.exe"
      ${StdUtils.GetFileNamePart} $0 "$INSTDIR"
      ; Only a folder that carries the old name is renamed; a folder someone chose stays.
      ${if} $0 == $oldShortcutName
        ${StdUtils.GetParentPath} $1 "$INSTDIR"
        StrCpy $INSTDIR "$1\${APP_FILENAME}"
        StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${endif}
      Pop $1
      Pop $0
    ${endif}
  !macroend

  ; Same entry, same arguments, same on/off choice in Task Manager (kept by name); only the exe it starts changes.
  ; An entry that starts anything else is left alone.
  !macro moveLoginEntry NAME
    ReadRegStr $0 HKCU "${RUN_KEY}" "${NAME}"
    StrCpy $1 '"$previousExe"'
    StrLen $2 $1
    StrCpy $3 $0 $2
    ${if} $3 != $1
      StrCpy $1 $previousExe
      StrLen $2 $1
      StrCpy $3 $0 $2
    ${endif}
    ${if} $3 == $1
      StrCpy $4 $0 "" $2
      WriteRegStr HKCU "${RUN_KEY}" "${NAME}" '"$appExe"$4'
    ${endif}
  !macroend

  !macro customInstall
    ${if} $previousExe != ""
      !insertmacro moveLoginEntry "${APP_ID}"
      !insertmacro moveLoginEntry "${LEGACY_LOGIN_NAME}"
      ; The old uninstaller leaves its now-empty directory after a rename. Never remove user files.
      Push $0
      ${StdUtils.GetParentPath} $0 "$previousExe"
      RMDir "$0"
      Pop $0
    ${endif}
  !macroend
!endif
!macro customInit
 ${IfNot} ${Silent}
  MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "${PRODUCT_NAME} 설치를 계속하면 실행 중인 작업이 모두 멈춰요. 작업을 마친 뒤 계속해 주세요.$\r$\nRunning works will stop if you continue installing ${PRODUCT_NAME}." IDOK continueF23
  Quit
  continueF23:
 ${EndIf}
!macroend
