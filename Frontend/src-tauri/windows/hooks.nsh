; BoomFlow NSIS Installer / Uninstaller Hooks
; 1) Detect Chinese / non-ASCII characters in the installation path (auto-adjusting Chinese
;    default $LOCALAPPDATA paths on fresh interactive installs, blocking non-ASCII paths on
;    the Directory page with real-time Chinese/English reminders, and guarding PreInstall)
;    because Cadence Allegro cannot load SKILL scripts from non-ASCII paths.
; 2) Detect running Cadence Allegro / OrCAD Capture processes and BoomFlow bridge locks
;    before overwriting or deleting files, showing a clear Chinese/English prompt instead
;    of NSIS's generic "Error opening file for writing" dialog.
; 3) Clean up all Cadence integration hooks (allegro.ilinit, capAutoLoad\boomflow_autoload.tcl)
;    and runtime temp directories during genuine uninstallation ($UpdateMode <> 1).

!define MUI_CUSTOMFUNCTION_GUIINIT BoomFlowOnGuiInit
!define MUI_DIRECTORYPAGE_TEXT_TOP "$BoomFlowDirTopText"
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "$BoomFlowDirGroupText"

Var BoomFlowAdjustedDir
Var BoomFlowDirTopText
Var BoomFlowDirGroupText

; Input:  string on top of stack
; Output: integer on top of stack (1 = contains Chinese / non-ASCII char, 0 = pure ASCII or empty)
Function BoomFlowHasNonAscii
  Exch $R0 ; $R0 = input string, original $R0 saved on stack
  Push $R1
  Push $R2
  Push $R3

  StrLen $R1 $R0
  ${If} $R1 = 0
    StrCpy $R3 0
  ${Else}
    ; In UTF-16LE (Unicode NSIS), every ASCII char (U+0000..U+007F) encodes to 1 UTF-8 byte,
    ; whereas every non-ASCII char (Chinese, fullwidth punctuation, supplementary planes, etc.)
    ; encodes to strictly more UTF-8 bytes than UTF-16 code units.
    System::Call 'kernel32::WideCharToMultiByte(i 65001, i 0, w R0, i R1, p 0, i 0, p 0, p 0) i.R2'
    ${If} $R2 <> $R1
      StrCpy $R3 1
    ${Else}
      StrCpy $R3 0
    ${EndIf}
  ${EndIf}

  StrCpy $R0 $R3
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; Input:  candidate directory path on top of stack
; Output: integer on top of stack (1 = pure ASCII and writable, 0 = otherwise)
Function BoomFlowTestWritableAsciiDir
  Exch $R0 ; $R0 = candidate path, original $R0 saved on stack
  Push $R1
  Push $R2
  Push $R3
  Push $R4

  StrCpy $R1 0
  ${If} $R0 == ""
    Goto bf_writable_done
  ${EndIf}

  Push $R0
  Call BoomFlowHasNonAscii
  Pop $R2
  ${If} $R2 <> 0
    Goto bf_writable_done
  ${EndIf}

  ; Reject if target already exists as a regular file rather than a directory
  StrCpy $R3 0 ; 1 if directory already existed before our write probe
  ${If} ${FileExists} "$R0\*.*"
    StrCpy $R3 1
  ${ElseIf} ${FileExists} "$R0"
    Goto bf_writable_done
  ${Else}
    ClearErrors
    CreateDirectory "$R0"
    ${If} ${Errors}
      Goto bf_writable_done
    ${EndIf}
  ${EndIf}

  ClearErrors
  FileOpen $R4 "$R0\.~boomflow_path_probe.tmp" w
  ${If} ${Errors}
    ${If} $R3 = 0
      RMDir "$R0"
    ${EndIf}
    Goto bf_writable_done
  ${EndIf}
  FileClose $R4
  Delete "$R0\.~boomflow_path_probe.tmp"

  ${If} $R3 = 0
    RMDir "$R0"
  ${EndIf}
  StrCpy $R1 1

  bf_writable_done:
  StrCpy $R0 $R1
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Exch $R0
FunctionEnd

; Runs once before GUI pages appear. If a fresh interactive install defaults to a
; $LOCALAPPDATA\<ProductName> path containing Chinese/non-ASCII characters (such as a
; Chinese Windows username), switch the suggested default directory to a writable pure-ASCII path.
Function BoomFlowOnGuiInit
  Push $R0
  Push $R1
  Push $R2

  StrCpy $BoomFlowAdjustedDir ""

  IfSilent bf_guiinit_done 0
  ClearErrors
  ${GetOptions} $CMDLINE "/P" $R0
  ${IfNot} ${Errors}
    Goto bf_guiinit_done
  ${EndIf}
  ClearErrors
  ${GetOptions} $CMDLINE "/UPDATE" $R0
  ${IfNot} ${Errors}
    Goto bf_guiinit_done
  ${EndIf}

  Push $INSTDIR
  Call BoomFlowHasNonAscii
  Pop $R0
  ${If} $R0 = 0
    Goto bf_guiinit_done
  ${EndIf}

  ; Only auto-adjust Tauri's default currentUser location, never an explicit /D=... path
  ; and never an existing BoomFlow installation (so PageReinstall can cleanly uninstall it first).
  ${If} $INSTDIR != "$LOCALAPPDATA\$(^Name)"
    Goto bf_guiinit_done
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
  ${OrIf} ${FileExists} "$INSTDIR\boomflow.exe"
  ${OrIf} ${FileExists} "$INSTDIR\Cadence\boomflow_bridge_server.exe"
    Goto bf_guiinit_done
  ${EndIf}

  ; Candidate 1: <SystemDrive>\BoomFlow (e.g. C:\BoomFlow)
  StrCpy $R1 $WINDIR 2
  ${If} $R1 != ""
    StrCpy $R2 "$R1\$(^Name)"
    Push $R2
    Call BoomFlowTestWritableAsciiDir
    Pop $R0
    ${If} $R0 = 1
      StrCpy $INSTDIR $R2
      StrCpy $BoomFlowAdjustedDir $R2
      Goto bf_guiinit_done
    ${EndIf}
  ${EndIf}

  ; Candidate 2: D:\BoomFlow (only if D:\ is a fixed local drive and differs from system drive)
  ${If} $R1 != "D:"
    System::Call 'kernel32::GetDriveTypeW(w "D:\") i.R0'
    ${If} $R0 = 3 ; DRIVE_FIXED
      StrCpy $R2 "D:\$(^Name)"
      Push $R2
      Call BoomFlowTestWritableAsciiDir
      Pop $R0
      ${If} $R0 = 1
        StrCpy $INSTDIR $R2
        StrCpy $BoomFlowAdjustedDir $R2
        Goto bf_guiinit_done
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; Candidate 3: %PUBLIC%\BoomFlow (e.g. C:\Users\Public\BoomFlow, writable by standard users)
  ReadEnvStr $R1 "PUBLIC"
  ${If} $R1 != ""
    StrCpy $R2 "$R1\$(^Name)"
    Push $R2
    Call BoomFlowTestWritableAsciiDir
    Pop $R0
    ${If} $R0 = 1
      StrCpy $INSTDIR $R2
      StrCpy $BoomFlowAdjustedDir $R2
      Goto bf_guiinit_done
    ${EndIf}
  ${EndIf}

  bf_guiinit_done:
  ; Pre-populate Directory page DirText variables so WM_INITDIALOG displays our localized
  ; reminder immediately (even before any user edit triggers EN_CHANGE).
  Push $INSTDIR
  Call BoomFlowHasNonAscii
  Pop $R0
  ${If} $R0 <> 0
    Push 1
  ${ElseIf} $BoomFlowAdjustedDir != ""
  ${AndIf} $INSTDIR == $BoomFlowAdjustedDir
    Push 2
  ${Else}
    Push 3
  ${EndIf}
  Call BoomFlowSetDirTexts

  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Input:  Directory page state on top of stack (1=invalid non-ASCII, 2=auto-adjusted, 3=normal)
; Output: populates $BoomFlowDirTopText and $BoomFlowDirGroupText
Function BoomFlowSetDirTexts
  Exch $R0
  ${If} $R0 = 1
    ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
      StrCpy $BoomFlowDirTopText "【检测到中文路径，无法继续安装】$\r$\n当前安装路径包含中文或非英文字符，Cadence Allegro 无法识别中文路径，会导致桥接失败及建库报错。$\r$\n请点击下方「浏览」修改为纯英文路径（例如 C:\BoomFlow 或 D:\BoomFlow）。"
      StrCpy $BoomFlowDirGroupText "安装目录（路径包含中文，请修改为纯英文路径）"
    ${Else}
      StrCpy $BoomFlowDirTopText "[Non-ASCII Path Detected - Cannot Continue]$\r$\nThe installation path contains Chinese or non-ASCII characters. Cadence Allegro cannot load scripts from non-ASCII paths, causing bridge and library failures.$\r$\nPlease click Browse and choose an English-only path (e.g. C:\BoomFlow or D:\BoomFlow)."
      StrCpy $BoomFlowDirGroupText "Destination Folder (Non-ASCII path not allowed)"
    ${EndIf}
  ${ElseIf} $R0 = 2
    ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
      StrCpy $BoomFlowDirTopText "【已自动切换纯英文默认路径】$\r$\n检测到当前系统用户目录包含中文，已自动为您调整为纯英文安装路径。$\r$\n注意：安装路径请勿包含中文或非英文字符，避免 Cadence Allegro 无法识别导致桥接失败。"
      StrCpy $BoomFlowDirGroupText "安装目录"
    ${Else}
      StrCpy $BoomFlowDirTopText "[Switched to English-Only Default Path]$\r$\nYour Windows user folder contains non-ASCII characters, so an English-only default path was selected automatically.$\r$\nNote: Keep the path English-only (no Chinese/non-ASCII characters) so Cadence Allegro bridge works properly."
      StrCpy $BoomFlowDirGroupText "Destination Folder"
    ${EndIf}
  ${Else}
    ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
      StrCpy $BoomFlowDirTopText "安装程序将把 $(^Name) 安装到下列文件夹。如需更改，请点击「浏览」。$\r$\n$\r$\n提示：安装路径中请不要包含中文或非英文字符，避免 Cadence Allegro 无法识别中文路径导致桥接失败。"
      StrCpy $BoomFlowDirGroupText "安装目录"
    ${Else}
      StrCpy $BoomFlowDirTopText "Setup will install $(^Name) in the following folder. To install in a different folder, click Browse.$\r$\n$\r$\nNote: Do not include Chinese or non-ASCII characters in the path, otherwise Cadence Allegro cannot load bridge scripts."
      StrCpy $BoomFlowDirGroupText "Destination Folder"
    ${EndIf}
  ${EndIf}
  Pop $R0
FunctionEnd

; Real-time validation on the Directory selection page:
; - Always reminds the user to choose an English-only (pure ASCII) path for Allegro compatibility.
; - Highlights Chinese / non-ASCII paths in red and disables the Install button until changed.
Function .onVerifyInstDir
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  Push $INSTDIR
  Call BoomFlowHasNonAscii
  Pop $R0 ; 1 = contains Chinese / non-ASCII, 0 = pure ASCII

  ; Target UI state:
  ;   1 = invalid (contains Chinese / non-ASCII -> red warning + disable Install)
  ;   2 = auto-adjusted default ASCII path (clear info notice)
  ;   3 = normal ASCII path (standard prompt + ASCII-path reminder)
  ${If} $R0 <> 0
    StrCpy $R1 1
  ${ElseIf} $BoomFlowAdjustedDir != ""
  ${AndIf} $INSTDIR == $BoomFlowAdjustedDir
    StrCpy $R1 2
  ${Else}
    StrCpy $R1 3
  ${EndIf}

  FindWindow $R3 "#32770" "" $HWNDPARENT
  ${If} $R3 <> 0
    GetDlgItem $R4 $R3 1006 ; DirText top label
    GetDlgItem $R5 $R3 1020 ; Destination folder groupbox
    ${If} $R4 <> 0
      ; Cache rendered state on the live label HWND (integer atom 0xBF01) so typing ASCII chars
      ; does not flicker, while navigating Back -> Next recreates the dialog and repaints cleanly.
      System::Call 'user32::GetPropW(p R4, p 0xBF01) i.R2'
      ${If} $R2 <> $R1
        System::Call 'user32::SetPropW(p R4, p 0xBF01, i R1)'
        Push $R1
        Call BoomFlowSetDirTexts

        ${If} $R1 = 1
          SetCtlColors $R4 0xCC0000 transparent
        ${Else}
          SetCtlColors $R4 "" transparent
        ${EndIf}

        SendMessage $R4 ${WM_SETTEXT} 0 "STR:$BoomFlowDirTopText"
        ${If} $R5 <> 0
          SendMessage $R5 ${WM_SETTEXT} 0 "STR:$BoomFlowDirGroupText"
        ${EndIf}
        ; RDW_INVALIDATE (0x1) | RDW_ERASE (0x4) | RDW_ALLCHILDREN (0x80) = 0x85
        System::Call 'user32::RedrawWindow(p R3, p 0, p 0, i 0x0085)'
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ${If} $R0 <> 0
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    Abort
  ${EndIf}

  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

; Final safety net in Section Install (handles /S, /P, /D=... or OTA /UPDATE on an older Chinese install path).
!macro BoomFlowEnsureAsciiInstallPath
  !define bfAsciiUid ${__LINE__}
  Push $0
  Push $R0
  Push $R1

  Push $INSTDIR
  Call BoomFlowHasNonAscii
  Pop $R0
  ${If} $R0 = 0
    Goto bf_ascii_ok_${bfAsciiUid}
  ${EndIf}

  IfSilent bf_ascii_silent_${bfAsciiUid} 0

  ; During passive in-app OTA update (/P /UPDATE) on an existing Chinese install path,
  ; clearly warn the user and let them choose whether to abort (recommended) or proceed.
  ${If} $PassiveMode = 1
  ${AndIf} $UpdateMode = 1
    ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
      StrCpy $R1 "检测到当前 BoomFlow 安装路径包含中文或非英文字符：$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\nCadence Allegro 无法识别包含中文的路径，会导致桥接失败及建库报错。$\r$\n$\r$\n强烈建议点击「否」取消本次更新，先卸载当前版本后重新安装到纯英文路径（例如 C:\BoomFlow 或 D:\BoomFlow）。$\r$\n$\r$\n是否仍要继续更新到此路径？"
    ${Else}
      StrCpy $R1 "The current BoomFlow installation path contains Chinese or non-ASCII characters:$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\nCadence Allegro cannot load scripts from non-ASCII paths, which causes bridge and library-generation failures.$\r$\n$\r$\nIt is strongly recommended to click No to cancel, uninstall BoomFlow, and reinstall it to an English-only path (e.g. C:\BoomFlow or D:\BoomFlow).$\r$\n$\r$\nDo you still want to continue updating to this path?"
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION|MB_YESNO|MB_DEFBUTTON2 "$R1" IDYES bf_ascii_ok_${bfAsciiUid}
    Goto bf_ascii_abort_${bfAsciiUid}
  ${EndIf}

  ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
    StrCpy $R1 "检测到安装路径包含中文或非英文字符：$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\nCadence Allegro 无法识别包含中文的路径，会导致桥接失败及建库报错。$\r$\n$\r$\n请重新运行安装程序并选择纯英文安装路径（例如 C:\BoomFlow 或 D:\BoomFlow）。"
  ${Else}
    StrCpy $R1 "The selected installation path contains Chinese or non-ASCII characters:$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\nCadence Allegro cannot load scripts from non-ASCII paths, which causes bridge and library-generation failures.$\r$\n$\r$\nPlease re-run the installer and choose an English-only path (e.g. C:\BoomFlow or D:\BoomFlow)."
  ${EndIf}
  MessageBox MB_ICONSTOP|MB_OK "$R1"
  Goto bf_ascii_abort_${bfAsciiUid}

  bf_ascii_silent_${bfAsciiUid}:
    System::Call 'kernel32::AttachConsole(i -1)i.r0'
    ${If} $0 <> 0
      System::Call 'kernel32::GetStdHandle(i -11)i.r0'
      ${If} $UpdateMode = 1
        FileWrite $0 "BoomFlow setup warning: installation path contains Chinese or non-ASCII characters, which may break Cadence Allegro bridge.$\r$\n"
      ${Else}
        FileWrite $0 "BoomFlow setup aborted: installation path contains Chinese or non-ASCII characters. Please pass a pure ASCII path (e.g. /D=C:\BoomFlow).$\r$\n"
      ${EndIf}
    ${EndIf}
    ${If} $UpdateMode = 1
      Goto bf_ascii_ok_${bfAsciiUid}
    ${EndIf}

  bf_ascii_abort_${bfAsciiUid}:
    Pop $R1
    Pop $R0
    Pop $0
    Abort

  bf_ascii_ok_${bfAsciiUid}:
    Pop $R1
    Pop $R0
    Pop $0
    !undef bfAsciiUid
!macroend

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
  !insertmacro BoomFlowEnsureAsciiInstallPath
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
