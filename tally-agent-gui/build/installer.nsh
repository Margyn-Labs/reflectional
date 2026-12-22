; Margyn Tally Agent: custom NSIS steps (electron-builder nsis.include).
;
; Why: the stock "is the app running?" check only tries a normal kill of the current user's copy.
; When the old agent was started as administrator (e.g. setup was run with "Run as administrator",
; so the app it launched afterwards is elevated) or an antivirus such as Quick Heal holds it, that
; kill fails and setup loops on "Margyn Tally Agent cannot be closed" forever. Seen on a design
; partner's PC on 21 Dec 2026 after several uninstall/reinstall attempts.
;
; What this does instead, in order, stopping as soon as no copy is left:
;   1. force-close every copy (any user), three tries. No /T: in a self-update this setup was started by the
;      app, and /T would close setup along with it. All of the app's processes share one name anyway;
;   2. ask Windows for permission once (UAC prompt) and force-close it as administrator;
;   3. only then tell the person in plain words to restart the PC and run setup again.
; Silent runs (the in-app updater) never show the UAC prompt or a box.

!macro _margynIsRunning _OUT
  ; The outer quotes matter: cmd /c strips the first and last quote of the line. Without them the command broke,
  ; every check said "not running", and setup never closed anything (found by the walk-in test, 22 Dec 2026).
  nsExec::Exec `"$SYSDIR\cmd.exe" /c ""$SYSDIR\tasklist.exe" /NH /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" | "$SYSDIR\find.exe" /I "${APP_EXECUTABLE_FILENAME}""`
  Pop ${_OUT} ; 0 = still running
!macroend

Var margynTry

!macro customCheckAppRunning
  StrCpy $margynTry 0

  margynCheck:
  !insertmacro _margynIsRunning $R0
  StrCmp $R0 0 0 margynDone

  DetailPrint `Closing "${PRODUCT_NAME}"...`
  IntOp $margynTry $margynTry + 1
  nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}"`
  Pop $R1
  Sleep 1500
  IntCmp $margynTry 3 0 margynCheck 0

  ; Still there after three force-closes: most likely started as administrator.
  !insertmacro _margynIsRunning $R0
  StrCmp $R0 0 0 margynDone
  IfSilent margynAsk
  DetailPrint `Asking Windows for permission to close "${PRODUCT_NAME}"...`
  ExecShellWait "runas" "$SYSDIR\taskkill.exe" `/F /IM "${APP_EXECUTABLE_FILENAME}"` SW_HIDE
  Sleep 2000
  !insertmacro _margynIsRunning $R0
  StrCmp $R0 0 0 margynDone

  margynAsk:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Margyn Tally Agent is still running and Windows will not let setup close it.$\r$\n$\r$\nPlease restart this computer, then open this setup file again.$\r$\n$\r$\nIf you use Quick Heal or another antivirus, open it first and allow Margyn Tally Agent." /SD IDCANCEL IDRETRY margynRetry
  Quit
  margynRetry:
  StrCpy $margynTry 0
  Goto margynCheck

  margynDone:
!macroend
