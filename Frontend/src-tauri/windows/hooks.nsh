; BoomFlow NSIS Installer / Uninstaller Hooks
; 1) Detect running Cadence Allegro / OrCAD Capture processes and BoomFlow bridge locks
;    before overwriting or deleting files, showing a clear Chinese/English prompt instead
;    of NSIS's generic "Error opening file for writing" dialog.
; 2) Clean up all Cadence integration hooks (allegro.ilinit, capAutoLoad\boomflow_autoload.tcl)
;    and runtime temp directories during genuine uninstallation ($UpdateMode <> 1).

!macro BoomFlowFindProcess procName
  !if "${INSTALLMODE}" == "currentUser"
    nsis_tauri_utils::FindProcessCurrentUser "${procName}"
  !else
    nsis_tauri_utils::FindProcess "${procName}"
  !endif
  Pop $R0
!macroend

!macro BoomFlowKillProcess procName
  !if "${INSTALLMODE}" == "currentUser"
    nsis_tauri_utils::KillProcessCurrentUser "${procName}"
  !else
    nsis_tauri_utils::KillProcess "${procName}"
  !endif
  Pop $R0
!macroend

!macro BoomFlowEnsureCadenceUnlocked isUninstall
  !define bfUid ${__LINE__}
  Push $R0
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7

  bf_cadence_check_${bfUid}:
    StrCpy $R3 0 ; 1 if any Cadence GUI process is running
    StrCpy $R4 0 ; 1 if bridge process or target files are still locked
    StrCpy $R5 "" ; human-readable list of blocking apps

    ; On a fresh first-time install (no existing bridge/library files and no running bridge),
    ; an open Allegro/Capture cannot lock anything we are about to install.
    !if ${isUninstall} == 0
      !insertmacro BoomFlowFindProcess "boomflow_bridge_server.exe"
      ${If} $R0 <> 0
      ${AndIfNot} ${FileExists} "$INSTDIR\Cadence\boomflow_bridge_server.exe"
      ${AndIfNot} ${FileExists} "$INSTDIR\Cadence\capture\OFF-PAGE.OLB"
        Goto bf_cadence_done_${bfUid}
      ${EndIf}
    !endif

    ; Detect running Cadence GUI processes (never force-kill them to avoid losing unsaved PCB/schematic work)
    !insertmacro BoomFlowFindProcess "allegro.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "$R5  - Cadence Allegro (allegro.exe)$\r$\n"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "apd.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "$R5  - Allegro Package Designer (apd.exe)$\r$\n"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "sip.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "$R5  - Allegro SiP Layout (sip.exe)$\r$\n"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "padstack_editor.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "$R5  - Cadence Padstack Editor (padstack_editor.exe)$\r$\n"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "Capture.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "$R5  - OrCAD Capture (Capture.exe)$\r$\n"
    ${EndIf}

    ; If no Cadence GUI is running, silently terminate any orphaned bridge server process
    ${If} $R3 = 0
      !insertmacro BoomFlowFindProcess "boomflow_bridge_server.exe"
      ${If} $R0 = 0
        !insertmacro BoomFlowKillProcess "boomflow_bridge_server.exe"
        Sleep 500
      ${EndIf}

      ; Re-check whether bridge process or key files remain locked
      !insertmacro BoomFlowFindProcess "boomflow_bridge_server.exe"
      ${If} $R0 = 0
        StrCpy $R4 1
        StrCpy $R5 "$R5  - BoomFlow Bridge Server (boomflow_bridge_server.exe)$\r$\n"
      ${EndIf}

      ${If} ${FileExists} "$INSTDIR\Cadence\boomflow_bridge_server.exe"
        ClearErrors
        FileOpen $R6 "$INSTDIR\Cadence\boomflow_bridge_server.exe" a
        ${If} ${Errors}
          StrCpy $R4 1
          ${If} $R5 == ""
            StrCpy $R5 "$R5  - Cadence\boomflow_bridge_server.exe$\r$\n"
          ${EndIf}
        ${Else}
          FileClose $R6
        ${EndIf}
      ${EndIf}

      ${If} ${FileExists} "$INSTDIR\Cadence\capture\OFF-PAGE.OLB"
        ClearErrors
        FileOpen $R6 "$INSTDIR\Cadence\capture\OFF-PAGE.OLB" a
        ${If} ${Errors}
          StrCpy $R4 1
          StrCpy $R5 "$R5  - Cadence\capture\OFF-PAGE.OLB$\r$\n"
        ${Else}
          FileClose $R6
        ${EndIf}
      ${EndIf}

      ${If} $R4 = 0
        Goto bf_cadence_done_${bfUid}
      ${EndIf}
    ${EndIf}

    ; Build clear localized prompt explaining the exact blocking Cadence process / file lock
    !if ${isUninstall} == 1
      ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
        StrCpy $R7 "检测到以下 Cadence 软件或桥接进程正在运行：$\r$\n$\r$\n$R5$\r$\n它们会占用 BoomFlow 安装目录中的桥接程序（boomflow_bridge_server.exe）或元件库文件，导致卸载无法清理干净或弹出文件占用报错。$\r$\n$\r$\n请先保存当前设计并关闭上述软件，然后点击「重试」继续卸载；或点击「取消」中止卸载。"
      ${Else}
        StrCpy $R7 "The following Cadence application(s) or BoomFlow bridge process(es) are currently running:$\r$\n$\r$\n$R5$\r$\nThey lock files inside the BoomFlow install directory (such as boomflow_bridge_server.exe or OFF-PAGE.OLB), preventing a clean uninstall.$\r$\n$\r$\nPlease save your work and close the application(s) above, then click Retry to continue, or Cancel to abort."
      ${EndIf}
    !else
      ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
        StrCpy $R7 "检测到以下 Cadence 软件或桥接进程正在运行：$\r$\n$\r$\n$R5$\r$\n它们会占用 BoomFlow 安装目录中的桥接程序（boomflow_bridge_server.exe）或元件库文件，直接继续安装会触发文件占用报错。$\r$\n$\r$\n请先保存当前设计并关闭上述软件，然后点击「重试」继续安装；或点击「取消」中止安装。"
      ${Else}
        StrCpy $R7 "The following Cadence application(s) or BoomFlow bridge process(es) are currently running:$\r$\n$\r$\n$R5$\r$\nThey lock files inside the BoomFlow install directory (such as boomflow_bridge_server.exe or OFF-PAGE.OLB), which causes file-in-use errors during installation.$\r$\n$\r$\nPlease save your work and close the application(s) above, then click Retry to continue, or Cancel to abort."
      ${EndIf}
    !endif

    IfSilent bf_cadence_silent_${bfUid} 0
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "$R7" IDRETRY bf_cadence_check_${bfUid}
    Goto bf_cadence_abort_${bfUid}

  bf_cadence_silent_${bfUid}:
    System::Call 'kernel32::AttachConsole(i -1)i.r0'
    ${If} $0 <> 0
      System::Call 'kernel32::GetStdHandle(i -11)i.r0'
      FileWrite $0 "BoomFlow setup aborted: Cadence or BoomFlow bridge process is locking installation files.$\r$\n"
    ${EndIf}

  bf_cadence_abort_${bfUid}:
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R0
    Abort

  bf_cadence_done_${bfUid}:
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R0
    !undef bfUid
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro BoomFlowEnsureCadenceUnlocked 0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro BoomFlowEnsureCadenceUnlocked 1

  ; Only clean up Cadence integration hooks on a genuine uninstall (preserve during /UPDATE)
  ${If} $UpdateMode <> 1
    ; Confirm/close BoomFlow before modifying allegro.ilinit / capAutoLoad so user Cancel stays clean
    !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"

    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
        DetailPrint "正在清理 Allegro / OrCAD Capture 启动配置与临时文件..."
      ${Else}
        DetailPrint "Cleaning up Cadence Allegro / OrCAD Capture hooks and temporary files..."
      ${EndIf}
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cleanup "$INSTDIR"' $R0
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Delete "$INSTDIR\Cadence\capture\OFF-PAGE.OLBlck"
    RMDir "$INSTDIR\Cadence\allegro\form"
    RMDir "$INSTDIR\Cadence\allegro\tools"
    RMDir "$INSTDIR\Cadence\allegro"
    RMDir "$INSTDIR\Cadence\capture\tools"
    RMDir "$INSTDIR\Cadence\capture"
    RMDir "$INSTDIR\Cadence"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
