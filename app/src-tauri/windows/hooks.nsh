!macro NSIS_HOOK_POSTINSTALL
  ; Ne bloque jamais une installation silencieuse / mise a jour automatique.
  IfSilent skip_freellmapi_docker

  ; Verifie si Docker Desktop est installe et demarre sur la machine Windows.
  nsExec::ExecToStack 'cmd /C docker info >NUL 2>&1'
  Pop $0
  Pop $1
  IntCmp $0 0 0 skip_freellmapi_docker skip_freellmapi_docker

  MessageBox MB_YESNO|MB_ICONQUESTION "Docker est detecte sur cet ordinateur.$\r$\n$\r$\nVoulez-vous installer et demarrer FreeLLMAPI dans Docker (port local 3001) maintenant ?$\r$\n(Vous pourrez aussi l'installer ou le gerer plus tard dans Parametres > FreeLLMAPI & Docker.)" IDNO skip_freellmapi_docker

  DetailPrint "Telechargement et demarrage de FreeLLMAPI dans Docker..."
  nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\windows\install-freellmapi-docker.ps1"'

  skip_freellmapi_docker:
!macroend
