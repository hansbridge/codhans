; 코단스 설치 파일 — 우클릭 「코단스로 열기」, 연결 프로그램 목록, 윈도우 「기본 앱」 설정 등록·해제 (2026-12-04, 기본 앱 12-05, 파일 종류별 아이콘 12-07)
; 윈도우는 앱이 스스로 기본 앱이 되지 못하게 막는다. 여기서는 고를 수 있는 목록에 올리기까지만 한다.

; 파일 아이콘(12-07): 확장자마다 파일 종류(ProgID)를 따로 두고 「흰 종이 + 앱 심볼 + 종류 글자」 아이콘을 붙인다.
; 아이콘은 도구/파일아이콘/만들기.mjs로 만들어 icons\files\<확장자>.ico로 설치된다.
!define HB_PREFIX "HansEditorC"
!define HB_LEGACY_PROGID "HansEditorC.File"
!define HB_EXE "CodHans.exe"
!define HB_APP "Software\Classes\Applications\${HB_EXE}"
; 0.91 전까지 쓰던 이름. 같은 앱(같은 자료 폴더)이 이름만 바뀌었으므로 업데이트 때 옛 설치 흔적을 걷는다
!define HB_OLD_NAME "한스에디터 C"
!define HB_OLD_UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\${HB_OLD_NAME}"
!define HB_CAPS "Software\HansBridge\HansEditorC\Capabilities"

!macro HB_EXT EXT LABEL
  WriteRegStr HKCU "Software\Classes\${HB_PREFIX}.${EXT}" "" "${LABEL} 문서 (코단스)"
  WriteRegStr HKCU "Software\Classes\${HB_PREFIX}.${EXT}\DefaultIcon" "" "$INSTDIR\icons\files\${EXT}.ico"
  WriteRegStr HKCU "Software\Classes\${HB_PREFIX}.${EXT}\shell\open\command" "" '"$INSTDIR\${HB_EXE}" "%1"'
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${HB_LEGACY_PROGID}"
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${HB_PREFIX}.${EXT}" ""
  WriteRegStr HKCU "${HB_APP}\SupportedTypes" ".${EXT}" ""
  WriteRegStr HKCU "${HB_CAPS}\FileAssociations" ".${EXT}" "${HB_PREFIX}.${EXT}"
!macroend

!macro HB_EXT_REMOVE EXT LABEL
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${HB_PREFIX}.${EXT}"
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "${HB_LEGACY_PROGID}"
  DeleteRegKey HKCU "Software\Classes\${HB_PREFIX}.${EXT}"
!macroend

!macro HB_EACH_EXT MACRO
  !insertmacro ${MACRO} md MD
  !insertmacro ${MACRO} markdown MD
  !insertmacro ${MACRO} txt TXT
  !insertmacro ${MACRO} log LOG
  !insertmacro ${MACRO} html HTML
  !insertmacro ${MACRO} htm HTML
  !insertmacro ${MACRO} css CSS
  !insertmacro ${MACRO} js JS
  !insertmacro ${MACRO} mjs MJS
  !insertmacro ${MACRO} ts TS
  !insertmacro ${MACRO} json JSON
  !insertmacro ${MACRO} xml XML
  !insertmacro ${MACRO} yml YML
  !insertmacro ${MACRO} yaml YML
  !insertmacro ${MACRO} toml TOML
  !insertmacro ${MACRO} ini INI
  !insertmacro ${MACRO} csv CSV
  !insertmacro ${MACRO} svg SVG
  !insertmacro ${MACRO} pdf PDF
  !insertmacro ${MACRO} ps1 PS1
  !insertmacro ${MACRO} bat BAT
  !insertmacro ${MACRO} py PY
  !insertmacro ${MACRO} sql SQL
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\*\shell\HansEditorC" "" "코단스로 열기"
  WriteRegStr HKCU "Software\Classes\*\shell\HansEditorC" "Icon" "$INSTDIR\${HB_EXE}"
  WriteRegStr HKCU "Software\Classes\*\shell\HansEditorC\command" "" '"$INSTDIR\${HB_EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\HansEditorC" "" "코단스로 열기"
  WriteRegStr HKCU "Software\Classes\Directory\shell\HansEditorC" "Icon" "$INSTDIR\${HB_EXE}"
  WriteRegStr HKCU "Software\Classes\Directory\shell\HansEditorC\command" "" '"$INSTDIR\${HB_EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\HansEditorC" "" "코단스로 열기"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\HansEditorC" "Icon" "$INSTDIR\${HB_EXE}"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\HansEditorC\command" "" '"$INSTDIR\${HB_EXE}" "%V"'
  WriteRegStr HKCU "${HB_APP}" "FriendlyAppName" "코단스"
  WriteRegStr HKCU "${HB_APP}\shell\open\command" "" '"$INSTDIR\${HB_EXE}" "%1"'

  ; 예전 공용 파일 종류 — 이미 기본 앱으로 골라 둔 파일이 계속 열리도록 남기고, 앱 아이콘 대신 문서 아이콘을 쓴다
  WriteRegStr HKCU "Software\Classes\${HB_LEGACY_PROGID}" "" "코단스 문서"
  WriteRegStr HKCU "Software\Classes\${HB_LEGACY_PROGID}\DefaultIcon" "" "$INSTDIR\icons\files\document.ico"
  WriteRegStr HKCU "Software\Classes\${HB_LEGACY_PROGID}\shell\open\command" "" '"$INSTDIR\${HB_EXE}" "%1"'
  WriteRegStr HKCU "${HB_CAPS}" "ApplicationName" "코단스"
  WriteRegStr HKCU "${HB_CAPS}" "ApplicationDescription" "마크다운·코드를 가볍게 열어 보고 고치는 편집기"
  !insertmacro HB_EACH_EXT HB_EXT
  WriteRegStr HKCU "Software\RegisteredApplications" "코단스" "${HB_CAPS}"

  ; 옛 이름 설치 정리: 바로 가기·프로그램 목록·설치 폴더를 걷고, 윈도우 시작 때 켜기는 새 실행 파일로 옮긴다
  ReadRegStr $0 HKCU "${HB_OLD_UNINST}" "DisplayName"
  ${If} $0 != ""
    Delete "$SMPROGRAMS\${HB_OLD_NAME}.lnk"
    Delete "$DESKTOP\${HB_OLD_NAME}.lnk"
    DeleteRegKey HKCU "${HB_OLD_UNINST}"
    DeleteRegKey HKCU "Software\${MANUFACTURER}\${HB_OLD_NAME}"
    DeleteRegValue HKCU "Software\RegisteredApplications" "${HB_OLD_NAME}"
    DeleteRegKey HKCU "Software\Classes\Applications\한스에디터C.exe"
    ${If} "$LOCALAPPDATA\${HB_OLD_NAME}" != "$INSTDIR"
      RMDir /r "$LOCALAPPDATA\${HB_OLD_NAME}"
    ${EndIf}
  ${EndIf}
  ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "HanseditorC"
  ${If} $1 != ""
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "HanseditorC" '"$INSTDIR\${HB_EXE}" --tray'
  ${EndIf}

  ; 탐색기에 연결 정보가 바뀌었다고 알린다
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\HansEditorC"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\HansEditorC"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\HansEditorC"
  DeleteRegKey HKCU "${HB_APP}"
  DeleteRegKey HKCU "Software\Classes\${HB_LEGACY_PROGID}"
  !insertmacro HB_EACH_EXT HB_EXT_REMOVE
  DeleteRegKey HKCU "Software\HansBridge\HansEditorC"
  DeleteRegValue HKCU "Software\RegisteredApplications" "코단스"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
