; PAN-8227: replaces the macro of app-builder-lib
; templates/nsis/include/extractAppPackage.nsh, which unpacks into
; $PLUGINSDIR\7z-out and then copies every file into the target folder.

!macroundef extractUsing7za
!macro extractUsing7za FILE
  !define EXTRACTED_IN_PLACE
  SetOutPath $INSTDIR
  Nsis7z::Extract "${FILE}"
  ; Extract reports no error, and a full disk leaves an app with missing files.
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  ; GetSize rounds down and electron-builder rounds ESTIMATED_SIZE to the nearest KB.
  IntOp $0 $0 + 1
  ${if} $0 < ${ESTIMATED_SIZE}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Overdeck could not be unpacked completely. Check that the disk has enough free space, then run the installer again." /SD IDOK
    SetErrorLevel 2
    Quit
  ${endIf}
!macroend
