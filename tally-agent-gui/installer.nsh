; Close a running Margyn before replacing it. The stock check asks Windows for this user's copy by name, which
; finds nothing on a PC where that name doesn't match, and then stops with "cannot be closed" (22 Dec 2026).
; No /T: during a self-update this installer was started by the app and must not be closed with it.
!macro customCheckAppRunning
  nsExec::Exec 'taskkill /F /IM "${APP_EXECUTABLE_FILENAME}"'
  Pop $0
  Sleep 2000
!macroend
