; PAN-8227: electron-builder includes this file by itself. It unpacks the app
; straight into the target folder (extract-in-place.nsh) instead of into Temp and
; then a copy. See docs/BUILD.md, "Windows installer".

!include "getProcessInfo.nsh"   ; the template leaves both out when customCheckAppRunning exists
Var pid

!ifndef BUILD_UNINSTALLER
  !include "LogicLib.nsh"
  Var unpackedKB
  Var unpackedRest   ; the bytes that do not fill a KB

  ; Adds the size of every file below the folder on the stack to the two
  ; variables. The sizes come from the folder listing. GetSize of FileFunc.nsh
  ; opens every file instead, and Defender then reads each one while the
  ; installer waits.
  Function AddFolderSize
    Exch $0      ; the folder
    Push $1      ; a WIN32_FIND_DATAW
    Push $2      ; the handle of the listing
    Push $3
    Push $4
    Push $5      ; a file name
    System::Call '*(&i592) p .r1'
    StrCpy $3 "$0\*"
    System::Call 'kernel32::FindFirstFileW(w r3, p r1) p .r2'
    ${if} $2 <> -1
      ${do}
        ; attributes, three times, size high, size low, two reserved, name
        System::Call '*$1(i .r3, i, i, i, i, i, i, i, i .r4, i, i, &w260 .r5)'
        IntOp $3 $3 & 0x10   ; a folder
        ${if} $3 = 0
          IntOp $3 $4 / 1024
          IntOp $unpackedKB $unpackedKB + $3
          IntOp $3 $4 % 1024
          IntOp $unpackedRest $unpackedRest + $3
        ${elseIf} $5 != "."
        ${andIf} $5 != ".."
          Push "$0\$5"
          Call AddFolderSize
        ${endIf}
        System::Call 'kernel32::FindNextFileW(p r2, p r1) i .r3'
      ${loopUntil} $3 = 0
      System::Call 'kernel32::FindClose(p r2)'
    ${endIf}
    System::Free $1
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!endif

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
