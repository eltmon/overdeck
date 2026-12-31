; PAN-8227: electron-builder includes this file by itself. It unpacks the app
; straight into the target folder (extract-in-place.nsh) instead of into Temp and
; then a copy. See docs/BUILD.md, "Windows installer".

!include "getProcessInfo.nsh"   ; the template leaves both out when customCheckAppRunning exists
Var pid

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  !else
    ; Without the app in the target folder, nothing can run from there.
    ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      !insertmacro IS_POWERSHELL_AVAILABLE
      !insertmacro _CHECK_APP_RUNNING
    ${endIf}
    ; Here, because this is the only hook between the definition of
    ; extractUsing7za and its use, and a macro cannot define another one.
    !include "extract-in-place.nsh"
  !endif
!macroend

!macro customInstall
  !ifndef EXTRACTED_IN_PLACE
    !error "the extractUsing7za of extract-in-place.nsh was not used: compare it with the templates of electron-builder"
  !endif
!macroend
