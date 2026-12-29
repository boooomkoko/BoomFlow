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
Var BoomFlowElevationTried
Var BoomFlowProbeSeq
Var BoomFlowFailedPath
Var BoomFlowClearedRoFiles
Var BoomFlowBackupDir
Var BoomFlowMainExeName
Var BoomFlowOwnBridgeCount
Var BoomFlowUnknownBridgeCount
Var BoomFlowStagedRtCreatedByUs
Var BoomFlowRuntimeLock

!macro BoomFlowIsUserAdmin outVar
  System::Call 'shell32::IsUserAnAdmin() i.${outVar}'
!macroend

; Probes whether an existing directory allows creating a temporary file, setting errVar to 0
; when writable (or non-existent) and to the Win32 GetLastError() code on failure (e.g. 5 =
; ERROR_ACCESS_DENIED, 225/226 = antivirus block). Uses a unique per-probe filename with
; CREATE_NEW + FILE_FLAG_DELETE_ON_CLOSE so pre-existing files are NEVER overwritten or deleted.
!macro BoomFlowProbeDirWritable dirPath errVar
  !define bfDirProbeUid ${__LINE__}
  StrCpy ${errVar} 0
  ${If} ${FileExists} "${dirPath}\*.*"
    IntOp $BoomFlowProbeSeq $BoomFlowProbeSeq + 1
    System::Call 'kernel32::GetCurrentProcessId() i.r0'
    System::Call 'kernel32::GetTickCount() i.r1'
    StrCpy $2 "${dirPath}\.~bf_probe_$0_$1_$BoomFlowProbeSeq.tmp"
    ; GENERIC_WRITE (0x40000000), share=0, CREATE_NEW (1),
    ; FILE_ATTRIBUTE_TEMPORARY (0x100) | FILE_FLAG_DELETE_ON_CLOSE (0x04000100)
    System::Call 'kernel32::CreateFileW(w r2, i 0x40000000, i 0, p 0, i 1, i 0x04000100, p 0) p.r0 ?e'
    Pop ${errVar}
    ${If} $0 <> -1
      System::Call 'kernel32::CloseHandle(p r0)'
      Delete "$2"
      StrCpy ${errVar} 0
    ${ElseIf} ${errVar} = 0
      StrCpy ${errVar} 5
    ${EndIf}
  ${EndIf}
  !undef bfDirProbeUid
!macroend

; Restores FILE_ATTRIBUTE_READONLY on any files whose read-only bit was cleared during preflight
; if installation or uninstallation aborts before completing.
!macro BoomFlowRestoreReadOnlyAttrsImpl
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  bf_ro_restore_loop:
    ${If} $BoomFlowClearedRoFiles == ""
      Goto bf_ro_restore_done
    ${EndIf}
    StrCpy $1 0
    StrLen $4 $BoomFlowClearedRoFiles
    bf_ro_find_sep:
      ${If} $1 >= $4
        StrCpy $2 "$BoomFlowClearedRoFiles"
        StrCpy $BoomFlowClearedRoFiles ""
        Goto bf_ro_apply_item
      ${EndIf}
      StrCpy $3 "$BoomFlowClearedRoFiles" 1 $1
      ${If} $3 == "|"
        StrCpy $2 "$BoomFlowClearedRoFiles" $1
        IntOp $1 $1 + 1
        StrCpy $BoomFlowClearedRoFiles "$BoomFlowClearedRoFiles" "" $1
        Goto bf_ro_apply_item
      ${EndIf}
      IntOp $1 $1 + 1
      Goto bf_ro_find_sep
    bf_ro_apply_item:
    ${If} $2 != ""
    ${AndIf} ${FileExists} "$2"
      System::Call 'kernel32::GetFileAttributesW(w r2) i.r0'
      ${If} $0 <> -1
        IntOp $0 $0 | 1
        System::Call 'kernel32::SetFileAttributesW(w r2, i r0) i.r3'
      ${EndIf}
    ${EndIf}
    Goto bf_ro_restore_loop
  bf_ro_restore_done:
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

Function BoomFlowRestoreReadOnlyAttrs
  !insertmacro BoomFlowRestoreReadOnlyAttrsImpl
FunctionEnd

Function un.BoomFlowRestoreReadOnlyAttrs
  !insertmacro BoomFlowRestoreReadOnlyAttrsImpl
FunctionEnd

; Inspects running `boomflow_bridge_server.exe` processes via CreateToolhelp32Snapshot +
; QueryFullProcessImageNameW, scoping strictly to `$INSTDIR\Cadence\boomflow_bridge_server.exe`
; so another copy (e.g. portable edition) running from a different folder is never killed or
; misreported. Input on stack: 1 = terminate own-copy bridge PIDs, 0 = inspect only.
; Outputs: $BoomFlowOwnBridgeCount and $BoomFlowUnknownBridgeCount.
!macro BoomFlowInspectOwnBridgeProcessesImpl
  Exch $R9 ; $R9 = doKill (0 or 1)
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8

  StrCpy $BoomFlowOwnBridgeCount 0
  StrCpy $BoomFlowUnknownBridgeCount 0
  StrCpy $8 "$INSTDIR\Cadence\"

  ; TH32CS_SNAPPROCESS (2)
  System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r0'
  ${If} $0 = -1
  ${OrIf} $0 = 0
    Goto bf_snap_done
  ${EndIf}

  ; 32-bit x86 Unicode PROCESSENTRY32W is 556 bytes (9 DWORD/PTR fields + WCHAR[260])
  System::Alloc 556
  Pop $1
  ${If} $1 = 0
    System::Call 'kernel32::CloseHandle(p r0)'
    Goto bf_snap_done
  ${EndIf}

  Push $R0
  Push $R1
  StrLen $R1 $8

  System::Call '*$1(i 556)'
  System::Call 'kernel32::Process32FirstW(p r0, p r1) i.r7'
  ${DoWhile} $7 <> 0
    System::Call '*$1(i, i, i.r2, i, i, i, i, i, i, &w260.r3)'
    ${If} $3 == "boomflow_bridge_server.exe"
      ; PROCESS_QUERY_LIMITED_INFORMATION (0x1000)
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r2) p.r4'
      ${If} $4 <> 0
        StrCpy $6 1024
        System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w.r5, *i r6 r6) i.r7'
        System::Call 'kernel32::CloseHandle(p r4)'
        ${If} $7 <> 0
          ; Match both legacy `$INSTDIR\Cadence\boomflow_bridge_server.exe` and versioned
          ; `$INSTDIR\Cadence\runtime\<id>\Cadence\boomflow_bridge_server.exe`, never foreign copies.
          StrCpy $R0 $5 $R1
          ${If} $R0 == $8
            IntOp $BoomFlowOwnBridgeCount $BoomFlowOwnBridgeCount + 1
            ${If} $R9 = 1
              ; PROCESS_TERMINATE (0x0001)
              System::Call 'kernel32::OpenProcess(i 0x0001, i 0, i r2) p.r4'
              ${If} $4 <> 0
                System::Call 'kernel32::TerminateProcess(p r4, i 0)'
                System::Call 'kernel32::CloseHandle(p r4)'
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${Else}
          IntOp $BoomFlowUnknownBridgeCount $BoomFlowUnknownBridgeCount + 1
        ${EndIf}
      ${Else}
        IntOp $BoomFlowUnknownBridgeCount $BoomFlowUnknownBridgeCount + 1
      ${EndIf}
    ${EndIf}
    System::Call '*$1(i 556)'
    System::Call 'kernel32::Process32NextW(p r0, p r1) i.r7'
  ${Loop}

  Pop $R1
  Pop $R0
  System::Free $1
  System::Call 'kernel32::CloseHandle(p r0)'

  bf_snap_done:
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $R9
!macroend

Function BoomFlowInspectOwnBridgeProcesses
  !insertmacro BoomFlowInspectOwnBridgeProcessesImpl
FunctionEnd

Function un.BoomFlowInspectOwnBridgeProcesses
  !insertmacro BoomFlowInspectOwnBridgeProcessesImpl
FunctionEnd

; Attempts a single UAC elevation ("runas") for non-silent installer runs when $INSTDIR
; requires Administrator write permission. Uses /BF_ELEVATED + $BoomFlowElevationTried to
; prevent loops, reads switches directly from $CMDLINE (safe before installer.nsi Var decls),
; re-wraps extracted /ARGS so outer quotes are never stripped across elevation hops,
; and passes unquoted /D=$INSTDIR last. Calls Quit on success.
!macro BoomFlowTrySelfElevate
  !define bfElevUid ${__LINE__}
  IfSilent bf_elev_skip_${bfElevUid} 0
  ${If} $BoomFlowElevationTried = 1
    Goto bf_elev_skip_${bfElevUid}
  ${EndIf}

  ClearErrors
  ${GetOptions} $CMDLINE "/BF_ELEVATED" $0
  ${IfNot} ${Errors}
    StrCpy $BoomFlowElevationTried 1
    Goto bf_elev_skip_${bfElevUid}
  ${EndIf}

  !insertmacro BoomFlowIsUserAdmin $0
  ${If} $0 <> 0
    StrCpy $BoomFlowElevationTried 1
    Goto bf_elev_skip_${bfElevUid}
  ${EndIf}

  StrCpy $BoomFlowElevationTried 1
  StrCpy $1 ""
  ClearErrors
  ${GetOptions} $CMDLINE "/P" $0
  ${IfNot} ${Errors}
    StrCpy $1 "$1 /P"
  ${EndIf}
  ClearErrors
  ${GetOptions} $CMDLINE "/UPDATE" $0
  ${IfNot} ${Errors}
    StrCpy $1 "$1 /UPDATE"
  ${EndIf}
  ClearErrors
  ${GetOptions} $CMDLINE "/NS" $0
  ${IfNot} ${Errors}
    StrCpy $1 "$1 /NS"
  ${EndIf}
  ClearErrors
  ${GetOptions} $CMDLINE "/R" $0
  ${IfNot} ${Errors}
    StrCpy $1 "$1 /R"
  ${EndIf}
  StrCpy $1 "$1 /BF_ELEVATED"
  ClearErrors
  ${GetOptions} $CMDLINE "/ARGS" $0
  ${IfNot} ${Errors}
    ${If} $0 != ""
      Push $3
      StrCpy $3 "'"
      ${StrLoc} $2 $0 $3 ">"
      ${If} $2 == ""
        StrCpy $1 "$1 /ARGS '$0'"
      ${Else}
        StrCpy $3 "$\`"
        ${StrLoc} $2 $0 $3 ">"
        ${If} $2 == ""
          StrCpy $1 "$1 /ARGS $\`$0$\`"
        ${Else}
          StrCpy $1 "$1 /ARGS $0"
        ${EndIf}
      ${EndIf}
      Pop $3
    ${EndIf}
  ${EndIf}
  ${If} $INSTDIR != ""
    ; NSIS requires /D=<dir> to be the final parameter and unquoted even with spaces.
    StrCpy $1 "$1 /D=$INSTDIR"
  ${EndIf}

  ; Trim leading space if present
  StrCpy $0 $1 1
  ${If} $0 == " "
    StrCpy $1 $1 "" 1
  ${EndIf}

  StrCpy $2 "$EXEPATH"
  System::Call 'shell32::ShellExecuteW(p $HWNDPARENT, w "runas", w r2, w r1, w "", i 1) p.r0'
  ${If} $0 > 32
    Quit
  ${EndIf}

  bf_elev_skip_${bfElevUid}:
  !undef bfElevUid
!macroend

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

  Push $0
  Push $1
  Push $2
  !insertmacro BoomFlowProbeDirWritable "$R0" $R4
  Pop $2
  Pop $1
  Pop $0
  ${If} $R4 <> 0
    ${If} $R3 = 0
      RMDir "$R0"
    ${EndIf}
    Goto bf_writable_done
  ${EndIf}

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
  Push $0
  Push $1
  Push $2
  Push $R0
  Push $R1
  Push $R2

  StrCpy $BoomFlowAdjustedDir ""
  StrCpy $BoomFlowElevationTried 0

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

  ; For interactive upgrades/reinstalls over an existing BoomFlow install in a protected
  ; directory (e.g. C:\Program Files\BoomFlow or Admin-owned C:\BoomFlow), self-elevate
  ; before PageReinstall runs uninstall.exe so both uninstall and install run elevated.
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
  ${OrIf} ${FileExists} "$INSTDIR\boomflow.exe"
  ${OrIf} ${FileExists} "$INSTDIR\Cadence\current.txt"
  ${OrIf} ${FileExists} "$INSTDIR\Cadence\boomflow_bridge_server.exe"
    !insertmacro BoomFlowProbeDirWritable "$INSTDIR" $R1
    ${If} $R1 = 0
      !insertmacro BoomFlowProbeDirWritable "$INSTDIR\Cadence" $R1
    ${EndIf}
    ${If} $R1 = 5
      !insertmacro BoomFlowTrySelfElevate
    ${EndIf}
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
  ${OrIf} ${FileExists} "$INSTDIR\Cadence\current.txt"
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
  Pop $2
  Pop $1
  Pop $0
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

; Probes whether $INSTDIR (and all existing Cadence subdirectories) are writable by the current
; process. Sets errVar to 0 when writable, or to the Win32 GetLastError() code on failure,
; recording the exact failing directory in $BoomFlowFailedPath.
!macro BoomFlowCheckInstallDirWritable isUninstall errVar
  !define bfInstDirUid ${__LINE__}
  StrCpy ${errVar} 0
  StrCpy $BoomFlowFailedPath ""

  !if ${isUninstall} == 0
    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      ClearErrors
      CreateDirectory "$INSTDIR"
      ${IfNot} ${FileExists} "$INSTDIR\*.*"
        StrCpy $2 "$INSTDIR"
        System::Call 'kernel32::CreateDirectoryW(w r2, p 0) i.r0 ?e'
        Pop ${errVar}
        ${If} ${errVar} = 0
        ${OrIf} ${errVar} = 3 ; ERROR_PATH_NOT_FOUND when a protected parent cannot be created
          StrCpy ${errVar} 5
        ${EndIf}
        StrCpy $BoomFlowFailedPath "$INSTDIR"
        Goto bf_instdir_done_${bfInstDirUid}
      ${EndIf}
    ${EndIf}
  !endif

  StrCpy $BoomFlowFailedPath "$INSTDIR"
  !insertmacro BoomFlowProbeDirWritable "$INSTDIR" ${errVar}
  ${If} ${errVar} <> 0
    Goto bf_instdir_done_${bfInstDirUid}
  ${EndIf}

  StrCpy $BoomFlowFailedPath "$INSTDIR\Cadence"
  !insertmacro BoomFlowProbeDirWritable "$INSTDIR\Cadence" ${errVar}
  ${If} ${errVar} <> 0
    Goto bf_instdir_done_${bfInstDirUid}
  ${EndIf}

  StrCpy $BoomFlowFailedPath "$INSTDIR\Cadence\allegro"
  !insertmacro BoomFlowProbeDirWritable "$INSTDIR\Cadence\allegro" ${errVar}
  ${If} ${errVar} <> 0
    Goto bf_instdir_done_${bfInstDirUid}
  ${EndIf}

  StrCpy $BoomFlowFailedPath "$INSTDIR\Cadence\capture"
  !insertmacro BoomFlowProbeDirWritable "$INSTDIR\Cadence\capture" ${errVar}
  ${If} ${errVar} <> 0
    Goto bf_instdir_done_${bfInstDirUid}
  ${EndIf}

  StrCpy $BoomFlowFailedPath "$INSTDIR\Cadence\runtime"
  !insertmacro BoomFlowProbeDirWritable "$INSTDIR\Cadence\runtime" ${errVar}
  ${If} ${errVar} <> 0
    Goto bf_instdir_done_${bfInstDirUid}
  ${EndIf}

  StrCpy $BoomFlowFailedPath ""

  bf_instdir_done_${bfInstDirUid}:
  !undef bfInstDirUid
!macroend

; Probes whether an existing file can be opened for write without sharing conflicts.
; Automatically clears accidental FILE_ATTRIBUTE_READONLY before classifying ERROR_ACCESS_DENIED
; and records cleared paths in $BoomFlowClearedRoFiles so they can be restored on abort.
; Sets errVar to 0 if writable (or missing), or to the Win32 GetLastError() code:
;   5    = ERROR_ACCESS_DENIED (ACL / elevation / security software)
;   32   = ERROR_SHARING_VIOLATION (locked by a running process)
;   33   = ERROR_LOCK_VIOLATION (byte-range lock)
;   225/226 = ERROR_VIRUS_INFECTED / ERROR_VIRUS_DELETED (antivirus quarantine)
!macro BoomFlowProbeFileWriteAccess filePath errVar
  !define bfFileProbeUid ${__LINE__}
  StrCpy ${errVar} 0
  ${If} ${FileExists} "${filePath}"
    StrCpy $2 "${filePath}"
    ; GENERIC_WRITE (0x40000000), FILE_SHARE_READ (1), OPEN_EXISTING (3)
    System::Call 'kernel32::CreateFileW(w r2, i 0x40000000, i 1, p 0, i 3, i 0, p 0) p.r0 ?e'
    Pop ${errVar}
    ${If} $0 <> -1
      System::Call 'kernel32::CloseHandle(p r0)'
      StrCpy ${errVar} 0
    ${ElseIf} ${errVar} = 5
      ; Check whether failure is caused solely by FILE_ATTRIBUTE_READONLY (0x1)
      System::Call 'kernel32::GetFileAttributesW(w r2) i.r0'
      ${If} $0 <> -1
        IntOp $1 $0 & 1
        ${If} $1 <> 0
          IntOp $0 $0 & 0xFFFFFFFE
          System::Call 'kernel32::SetFileAttributesW(w r2, i r0) i.r1'
          ${If} $1 <> 0
            ; Track cleared read-only file so aborting preflight/install restores it cleanly
            ${If} $BoomFlowClearedRoFiles == ""
              StrCpy $BoomFlowClearedRoFiles "$2"
            ${Else}
              StrCpy $BoomFlowClearedRoFiles "$BoomFlowClearedRoFiles|$2"
            ${EndIf}
            System::Call 'kernel32::CreateFileW(w r2, i 0x40000000, i 1, p 0, i 3, i 0, p 0) p.r0 ?e'
            Pop ${errVar}
            ${If} $0 <> -1
              System::Call 'kernel32::CloseHandle(p r0)'
              StrCpy ${errVar} 0
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${ElseIf} ${errVar} = 0
      StrCpy ${errVar} 32
    ${EndIf}
  ${EndIf}
  !undef bfFileProbeUid
!macroend

; Records a file write-probe failure into $R4/$R5/$R6/$R8 with exact Win32 classification.
!macro BoomFlowRecordFileProbeError relLabel errCode
  StrCpy $R4 1
  ${If} ${errCode} = 225
  ${OrIf} ${errCode} = 226
    StrCpy $R8 2
    StrCpy $R6 "$R6  - ${relLabel} (Win32 Error ${errCode})$\r$\n"
  ${ElseIf} ${errCode} = 5
    ${If} $R8 = 0
      StrCpy $R8 3
    ${EndIf}
    StrCpy $R6 "$R6  - ${relLabel} (Win32 Error 5)$\r$\n"
  ${Else}
    ${If} $R8 = 0
      StrCpy $R8 1
    ${EndIf}
    StrCpy $R5 "$R5  - ${relLabel} (Win32 Error ${errCode})$\r$\n"
  ${EndIf}
!macroend

; Preflights EVERY existing regular file inside `dirPath` (not just bridge EXE & OLB) so
; locked .il/.tcl/.form/.olb/.exe resources are caught BEFORE main EXE replacement begins.
!macro BoomFlowProbeAllFilesInDir dirPath relPrefix
  !define bfScanUid ${__LINE__}
  ${If} ${FileExists} "${dirPath}\*.*"
    ClearErrors
    FindFirst $R2 $R7 "${dirPath}\*.*"
    bf_scan_loop_${bfScanUid}:
      ${If} $R7 == ""
        Goto bf_scan_done_${bfScanUid}
      ${EndIf}
      ${If} $R7 != "."
      ${AndIf} $R7 != ".."
        StrCpy $2 "${dirPath}\$R7"
        System::Call 'kernel32::GetFileAttributesW(w r2) i.r0'
        ${If} $0 <> -1
          IntOp $1 $0 & 0x10 ; FILE_ATTRIBUTE_DIRECTORY
          ${If} $1 = 0
            !insertmacro BoomFlowProbeFileWriteAccess "${dirPath}\$R7" $R1
            ${If} $R1 <> 0
              !insertmacro BoomFlowRecordFileProbeError "${relPrefix}\$R7" $R1
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      FindNext $R2 $R7
      Goto bf_scan_loop_${bfScanUid}
    bf_scan_done_${bfScanUid}:
    FindClose $R2
  ${EndIf}
  !undef bfScanUid
!macroend

; Verifies a file exists and matches its exact expected byte size (or > 0 when expectedSize = -1).
!macro BoomFlowVerifyFileExactSize filePath expectedSize errPathVar errCodeVar
  !define bfVerUid ${__LINE__}
  StrCpy ${errCodeVar} 0
  StrCpy $2 "${filePath}"
  ; GENERIC_READ (0x80000000), FILE_SHARE_READ|WRITE|DELETE (7), OPEN_EXISTING (3)
  System::Call 'kernel32::CreateFileW(w r2, i 0x80000000, i 7, p 0, i 3, i 0, p 0) p.r0 ?e'
  Pop $1
  ${If} $0 = -1
    StrCpy ${errPathVar} "${filePath}"
    StrCpy ${errCodeVar} 1
  ${Else}
    System::Call 'kernel32::GetFileSize(p r0, p 0) i.r1'
    System::Call 'kernel32::CloseHandle(p r0)'
    !if "${expectedSize}" == "-1"
      ${If} $1 <= 0
        StrCpy ${errPathVar} "${filePath}"
        StrCpy ${errCodeVar} 2
      ${EndIf}
    !else
      ${If} $1 <> ${expectedSize}
        StrCpy ${errPathVar} "${filePath}"
        StrCpy ${errCodeVar} 2
      ${EndIf}
    !endif
  ${EndIf}
  !undef bfVerUid
!macroend

!if /FileExists "${__FILEDIR__}\..\generated\boomflow-resource-manifest.nsh"
  !include "${__FILEDIR__}\..\generated\boomflow-resource-manifest.nsh"
!else
  !macro BoomFlowVerifyStagedResources errPathVar errCodeVar
    !define bfFallbackVerUid ${__LINE__}
    StrCpy ${errPathVar} ""
    StrCpy ${errCodeVar} 0
    !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\Cadence\boomflow_bridge_server.exe" -1 ${errPathVar} ${errCodeVar}
    ${If} ${errCodeVar} <> 0
      Goto bf_fallback_ver_done_${bfFallbackVerUid}
    ${EndIf}
    !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\Cadence\allegro\boomflow_bridge.il" -1 ${errPathVar} ${errCodeVar}
    ${If} ${errCodeVar} <> 0
      Goto bf_fallback_ver_done_${bfFallbackVerUid}
    ${EndIf}
    !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\Cadence\capture\capture_bridge.tcl" -1 ${errPathVar} ${errCodeVar}
    ${If} ${errCodeVar} <> 0
      Goto bf_fallback_ver_done_${bfFallbackVerUid}
    ${EndIf}
    !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\Cadence\capture\OFF-PAGE.OLB" -1 ${errPathVar} ${errCodeVar}
    bf_fallback_ver_done_${bfFallbackVerUid}:
    !undef bfFallbackVerUid
  !macroend
!endif

; Match cadence_runtime::try_lock_runtime. Wait for any short GC already in flight.
Function BoomFlowLockRuntime
  Push $0
  Push $1
  Push $2
  CreateDirectory "$INSTDIR\Cadence"
  StrCpy $2 "$INSTDIR\Cadence\.boomflow-runtime.lock"
  StrCpy $1 50
  bf_lock_retry:
    ; GENERIC_WRITE, exclusive, CREATE_NEW, FILE_FLAG_DELETE_ON_CLOSE
    System::Call 'kernel32::CreateFileW(w r2, i 0x40000000, i 0, p 0, i 1, i 0x04000000, p 0) p.r0'
    ${If} $0 = -1
      IntOp $1 $1 - 1
      ${If} $1 > 0
        Sleep 100
        Goto bf_lock_retry
      ${EndIf}
      ${If} $LANGUAGE == 2052
        MessageBox MB_ICONSTOP|MB_OK "无法锁定 Cadence 运行目录，请等待其他安装或清理完成后重试。" /SD IDOK
      ${Else}
        MessageBox MB_ICONSTOP|MB_OK "Cannot lock the Cadence runtime directory. Retry after installation or cleanup finishes." /SD IDOK
      ${EndIf}
      Abort
    ${EndIf}
  StrCpy $BoomFlowRuntimeLock $0
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function BoomFlowUnlockRuntime
  Push $0
  StrCpy $0 $BoomFlowRuntimeLock
  System::Call 'kernel32::CloseHandle(p r0)'
  StrCpy $BoomFlowRuntimeLock ""
  Pop $0
FunctionEnd

; Back up ONLY the files that NSIS overwrites in place (main EXE, the two entrypoint stubs,
; and current.txt). Existing runtime/<old-id> folders stay untouched in place so rollback is
; instantaneous and never copies gigabytes/old runtimes into $TEMP.
Function BoomFlowBackupExistingInstall
  Push $0
  Push $1
  StrCpy $BoomFlowBackupDir ""
  ; Record whether this installer is about to CREATE the staged runtime directory. Rollback may
  ; only delete it in that case; on a same-version repair install the staged ID equals the
  ; ACTIVE runtime and deleting it would break every running Allegro / Capture session.
  StrCpy $BoomFlowStagedRtCreatedByUs "0"
  !ifdef BOOMFLOW_STAGED_RUNTIME_ID
    ${IfNot} ${FileExists} "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\*.*"
      StrCpy $BoomFlowStagedRtCreatedByUs "1"
    ${EndIf}
  !endif
  ${If} $BoomFlowMainExeName != ""
  ${AndIf} ${FileExists} "$INSTDIR\$BoomFlowMainExeName"
    Goto bf_do_backup
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\Cadence\current.txt"
  ${OrIf} ${FileExists} "$INSTDIR\Cadence\allegro\boomflow_bridge.il"
  ${OrIf} ${FileExists} "$INSTDIR\Cadence\capture\capture_bridge.tcl"
    Goto bf_do_backup
  ${EndIf}
  Goto bf_backup_done
  bf_do_backup:
    System::Call 'kernel32::GetCurrentProcessId() i.r0'
    System::Call 'kernel32::GetTickCount() i.r1'
    StrCpy $BoomFlowBackupDir "$TEMP\bf_inst_backup_$0_$1"
    CreateDirectory "$BoomFlowBackupDir"
    ${If} $BoomFlowMainExeName != ""
    ${AndIf} ${FileExists} "$INSTDIR\$BoomFlowMainExeName"
      CopyFiles /SILENT "$INSTDIR\$BoomFlowMainExeName" "$BoomFlowBackupDir"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\Cadence\current.txt"
      CreateDirectory "$BoomFlowBackupDir\Cadence"
      CopyFiles /SILENT "$INSTDIR\Cadence\current.txt" "$BoomFlowBackupDir\Cadence"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\Cadence\allegro\boomflow_bridge.il"
      CreateDirectory "$BoomFlowBackupDir\Cadence\allegro"
      CopyFiles /SILENT "$INSTDIR\Cadence\allegro\boomflow_bridge.il" "$BoomFlowBackupDir\Cadence\allegro"
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\Cadence\capture\capture_bridge.tcl"
      CreateDirectory "$BoomFlowBackupDir\Cadence\capture"
      CopyFiles /SILENT "$INSTDIR\Cadence\capture\capture_bridge.tcl" "$BoomFlowBackupDir\Cadence\capture"
    ${EndIf}
  bf_backup_done:
  Pop $1
  Pop $0
FunctionEnd

Function BoomFlowRestoreBackup
  ; Failure before lock acquisition, or a second call from .onInstFailed after rollback.
  ${If} $BoomFlowRuntimeLock == ""
    Return
  ${EndIf}
  ${If} $BoomFlowBackupDir != ""
  ${AndIf} ${FileExists} "$BoomFlowBackupDir\*.*"
    ${If} $BoomFlowMainExeName != ""
    ${AndIf} ${FileExists} "$BoomFlowBackupDir\$BoomFlowMainExeName"
      CopyFiles /SILENT "$BoomFlowBackupDir\$BoomFlowMainExeName" "$INSTDIR"
    ${EndIf}
    ${If} ${FileExists} "$BoomFlowBackupDir\Cadence\current.txt"
      CreateDirectory "$INSTDIR\Cadence"
      CopyFiles /SILENT "$BoomFlowBackupDir\Cadence\current.txt" "$INSTDIR\Cadence"
    ${Else}
      Delete "$INSTDIR\Cadence\current.txt"
    ${EndIf}
    ${If} ${FileExists} "$BoomFlowBackupDir\Cadence\allegro\boomflow_bridge.il"
      CreateDirectory "$INSTDIR\Cadence\allegro"
      CopyFiles /SILENT "$BoomFlowBackupDir\Cadence\allegro\boomflow_bridge.il" "$INSTDIR\Cadence\allegro"
    ${EndIf}
    ${If} ${FileExists} "$BoomFlowBackupDir\Cadence\capture\capture_bridge.tcl"
      CreateDirectory "$INSTDIR\Cadence\capture"
      CopyFiles /SILENT "$BoomFlowBackupDir\Cadence\capture\capture_bridge.tcl" "$INSTDIR\Cadence\capture"
    ${EndIf}
    RMDir /r "$BoomFlowBackupDir"
  ${EndIf}
  Delete "$INSTDIR\Cadence\current.next.txt"
  !ifdef BOOMFLOW_STAGED_RUNTIME_ID
    ${If} $BoomFlowStagedRtCreatedByUs == "1"
    ${AndIf} ${FileExists} "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\*.*"
      RMDir /r "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}"
    ${EndIf}
  !endif
  StrCpy $BoomFlowStagedRtCreatedByUs "0"
  RMDir "$INSTDIR\Cadence\runtime"
  StrCpy $BoomFlowBackupDir ""
  Call BoomFlowUnlockRuntime
FunctionEnd

Function .onInstFailed
  Call BoomFlowRestoreBackup
  Call BoomFlowRestoreReadOnlyAttrs
FunctionEnd

!macro BoomFlowFindProcess procName
  !if "${INSTALLMODE}" == "currentUser"
    nsis_tauri_utils::FindProcessCurrentUser "${procName}"
    Pop $R0
    ; FindProcessCurrentUser calls OpenProcessToken and skips elevated (Administrator)
    ; processes of the same user when this installer runs un-elevated. Fall back to
    ; snapshot-only FindProcess so elevated Cadence / bridge processes are never missed.
    ${If} $R0 <> 0
      nsis_tauri_utils::FindProcess "${procName}"
      Pop $R0
    ${EndIf}
  !else
    nsis_tauri_utils::FindProcess "${procName}"
    Pop $R0
  !endif
!macroend

!macro BoomFlowEnsureCadenceUnlocked isUninstall
  !define bfUid ${__LINE__}
  Push $0
  Push $1
  Push $2
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  Push $R8
  Push $R9

  StrCpy $R9 0 ; passive-mode automatic retry counter (absorbs brief exit races)

  bf_cadence_check_${bfUid}:
    StrCpy $BoomFlowOwnBridgeCount 0
    StrCpy $R3 0  ; 1 if any Cadence GUI process is running
    StrCpy $R4 0  ; 1 if bridge process or target files are blocked
    StrCpy $R5 "" ; human-readable list of blocking processes / locked files
    StrCpy $R6 "" ; human-readable list of permission-denied or AV-blocked paths
    StrCpy $R8 0  ; block kind: 0=none, 1=process/lock, 2=antivirus(225/226), 3=permission(5)

    ; 1) Verify directory write permissions FIRST across $INSTDIR and all existing Cadence
    ;    subdirectories so Win32 5 / 225 / 226 are classified accurately with exact subpath.
    !insertmacro BoomFlowCheckInstallDirWritable ${isUninstall} $R1
    ${If} $R1 <> 0
      ${If} $R1 = 225
      ${OrIf} $R1 = 226
        StrCpy $R8 2
        StrCpy $R6 "  - $BoomFlowFailedPath (Win32 Error $R1)$\r$\n"
      ${ElseIf} $R1 = 5
        !if ${isUninstall} == 0
          !insertmacro BoomFlowTrySelfElevate
        !endif
        StrCpy $R8 3
        StrCpy $R6 "  - $BoomFlowFailedPath (Win32 Error $R1)$\r$\n"
      ${Else}
        StrCpy $R8 1
        StrCpy $R5 "  - $BoomFlowFailedPath (Win32 Error $R1)$\r$\n"
      ${EndIf}
      Goto bf_cadence_prompt_${bfUid}
    ${EndIf}

    ; 2) For install / OTA updates (isUninstall == 0), versioned Cadence runtimes write into
    ;    a brand-new `$INSTDIR\Cadence\runtime\<new-id>\` folder and NEVER overwrite old
    ;    `boomflow_bridge_server.exe` or `OFF-PAGE.OLB` files locked by running Allegro/Capture.
    ;    Only preflight files we actually overwrite in place (main EXE, the two text stubs,
    ;    pointer files, and—only on an exact same-version reinstall—the target runtime binary).
    !if ${isUninstall} == 0
      nsis_tauri_utils::FindProcessCurrentUser "${MAINBINARYNAME}.exe"
      Pop $R0
      ${If} $R0 <> 0
        !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\${MAINBINARYNAME}.exe" $R1
        ${If} $R1 <> 0
          !insertmacro BoomFlowRecordFileProbeError "${MAINBINARYNAME}.exe" $R1
        ${EndIf}
      ${EndIf}

      !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\Cadence\allegro\boomflow_bridge.il" $R1
      ${If} $R1 <> 0
        !insertmacro BoomFlowRecordFileProbeError "Cadence\allegro\boomflow_bridge.il" $R1
      ${EndIf}

      !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\Cadence\capture\capture_bridge.tcl" $R1
      ${If} $R1 <> 0
        !insertmacro BoomFlowRecordFileProbeError "Cadence\capture\capture_bridge.tcl" $R1
      ${EndIf}

      !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\Cadence\current.txt" $R1
      ${If} $R1 <> 0
        !insertmacro BoomFlowRecordFileProbeError "Cadence\current.txt" $R1
      ${EndIf}

      !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\Cadence\current.next.txt" $R1
      ${If} $R1 <> 0
        !insertmacro BoomFlowRecordFileProbeError "Cadence\current.next.txt" $R1
      ${EndIf}

      !ifdef BOOMFLOW_STAGED_RUNTIME_ID
        ; Only relevant when reinstalling the EXACT SAME version over itself while running.
        ; Normal version upgrades always have a brand-new BOOMFLOW_STAGED_RUNTIME_ID directory.
        ${If} ${FileExists} "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\boomflow_bridge_server.exe"
          !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\boomflow_bridge_server.exe" $R1
          ${If} $R1 <> 0
            !insertmacro BoomFlowRecordFileProbeError "Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\boomflow_bridge_server.exe" $R1
            Push 0
            Call BoomFlowInspectOwnBridgeProcesses
          ${EndIf}
        ${EndIf}
      !endif

      ${If} $R4 = 0
        Goto bf_cadence_done_${bfUid}
      ${EndIf}
    !else
      ; Genuine uninstall (isUninstall == 1): inspect running bridge processes scoped strictly
      ; to $INSTDIR\Cadence\ and preflight files so uninstall removes everything cleanly.
      Push 0
      Call un.BoomFlowInspectOwnBridgeProcesses

      !insertmacro BoomFlowProbeAllFilesInDir "$INSTDIR\Cadence" "Cadence"
      !insertmacro BoomFlowProbeAllFilesInDir "$INSTDIR\Cadence\allegro" "Cadence\allegro"
      !insertmacro BoomFlowProbeAllFilesInDir "$INSTDIR\Cadence\capture" "Cadence\capture"

      ${If} $BoomFlowOwnBridgeCount = 0
      ${AndIf} $R4 = 0
        Goto bf_cadence_done_${bfUid}
      ${EndIf}
    !endif

    ; File-level antivirus block or permission denial takes priority over Cadence GUI prompts
    ${If} $R8 = 2
      Goto bf_cadence_prompt_${bfUid}
    ${EndIf}
    ${If} $R8 = 3
    ${AndIf} $BoomFlowOwnBridgeCount = 0
      !if ${isUninstall} == 0
        !insertmacro BoomFlowTrySelfElevate
      !endif
      Goto bf_cadence_prompt_${bfUid}
    ${EndIf}

    ; 4) Own bridge is running OR a file in $INSTDIR is locked: check Cadence GUI processes
    ;    (including elevated Admin instances; never force-kill user EDA windows).
    !insertmacro BoomFlowFindProcess "allegro.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "  - Cadence Allegro (allegro.exe)$\r$\n$R5"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "apd.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "  - Allegro Package Designer (apd.exe)$\r$\n$R5"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "sip.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "  - Allegro SiP Layout (sip.exe)$\r$\n$R5"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "padstack_editor.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "  - Cadence Padstack Editor (padstack_editor.exe)$\r$\n$R5"
    ${EndIf}

    !insertmacro BoomFlowFindProcess "Capture.exe"
    ${If} $R0 = 0
      StrCpy $R3 1
      StrCpy $R5 "  - OrCAD Capture (Capture.exe)$\r$\n$R5"
    ${EndIf}

    ${If} $R3 = 1
      StrCpy $R8 1
      Goto bf_cadence_maybe_retry_${bfUid}
    ${EndIf}

    ; 5) No Cadence GUI detected: terminate ONLY our own $INSTDIR orphaned bridge server PIDs
    ;    and re-verify cleanly. Never touch another copy's bridge process.
    ${If} $BoomFlowOwnBridgeCount > 0
      Push 1
      !if ${isUninstall} == 1
        Call un.BoomFlowInspectOwnBridgeProcesses
      !else
        Call BoomFlowInspectOwnBridgeProcesses
      !endif
      Sleep 500
      Push 0
      !if ${isUninstall} == 1
        Call un.BoomFlowInspectOwnBridgeProcesses
      !else
        Call BoomFlowInspectOwnBridgeProcesses
      !endif
      ${If} $BoomFlowOwnBridgeCount = 0
        ; Re-probe files now that our orphaned bridge exited
        StrCpy $R4 0
        StrCpy $R5 ""
        StrCpy $R6 ""
        StrCpy $R8 0
        !if ${isUninstall} == 1
          !insertmacro BoomFlowProbeAllFilesInDir "$INSTDIR\Cadence" "Cadence"
          !insertmacro BoomFlowProbeAllFilesInDir "$INSTDIR\Cadence\allegro" "Cadence\allegro"
          !insertmacro BoomFlowProbeAllFilesInDir "$INSTDIR\Cadence\capture" "Cadence\capture"
        !else
          !ifdef BOOMFLOW_STAGED_RUNTIME_ID
            !insertmacro BoomFlowProbeFileWriteAccess "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\boomflow_bridge_server.exe" $R1
            ${If} $R1 <> 0
              !insertmacro BoomFlowRecordFileProbeError "Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\boomflow_bridge_server.exe" $R1
            ${EndIf}
          !endif
        !endif
        ${If} $R4 = 0
          Goto bf_cadence_done_${bfUid}
        ${EndIf}
      ${Else}
        StrCpy $R4 1
        StrCpy $R8 1
        !insertmacro BoomFlowIsUserAdmin $0
        ${If} $0 = 0
          ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
            StrCpy $R5 "$R5  - BoomFlow Bridge Server ($INSTDIR\Cadence\boomflow_bridge_server.exe，可能为管理员权限残留进程)$\r$\n"
          ${Else}
            StrCpy $R5 "$R5  - BoomFlow Bridge Server ($INSTDIR\Cadence\boomflow_bridge_server.exe - may be running as Administrator)$\r$\n"
          ${EndIf}
        ${Else}
          StrCpy $R5 "$R5  - BoomFlow Bridge Server ($INSTDIR\Cadence\boomflow_bridge_server.exe)$\r$\n"
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ${If} $R4 = 0
      Goto bf_cadence_done_${bfUid}
    ${EndIf}

    ${If} $R8 = 2
    ${OrIf} $R8 = 3
      Goto bf_cadence_prompt_${bfUid}
    ${EndIf}

  bf_cadence_maybe_retry_${bfUid}:
    ; In passive OTA mode (/P), absorb one brief teardown race (e.g. BoomFlow / Capture exiting)
    ; before interrupting the user with a modal dialog.
    !if ${isUninstall} == 0
      ${If} $PassiveMode = 1
      ${AndIf} $R9 = 0
        IntOp $R9 $R9 + 1
        Sleep 800
        Goto bf_cadence_check_${bfUid}
      ${EndIf}
    !endif

  bf_cadence_prompt_${bfUid}:
    ; Build clear localized prompt matching the exact failure category ($R8)
    ${If} $R8 = 3
      !if ${isUninstall} == 1
        ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
          StrCpy $R7 "当前没有权限修改 BoomFlow 安装目录中的文件：$\r$\n$\r$\n$R6$\r$\n常见原因：安装目录位于系统受保护路径（如 C:\Program Files\BoomFlow）或需要管理员权限，也可能是安全/加密软件限制了写入。$\r$\n$\r$\n请右键使用「以管理员身份运行」卸载程序（或在安全软件中放行后），点击「重试」继续；或点击「取消」中止卸载。"
        ${Else}
          StrCpy $R7 "Insufficient permissions to modify files in the BoomFlow install folder:$\r$\n$\r$\n$R6$\r$\nThis usually happens when BoomFlow is installed in a protected folder (e.g. C:\Program Files\BoomFlow) requiring Administrator rights, or blocked by security software.$\r$\n$\r$\nPlease run the uninstaller as Administrator (or allow access in security software) and click Retry, or click Cancel to abort."
        ${EndIf}
      !else
        ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
          StrCpy $R7 "当前没有权限写入 BoomFlow 安装目录：$\r$\n$\r$\n$R6$\r$\n常见原因：BoomFlow 安装在需要管理员权限的路径（如 C:\Program Files\BoomFlow），您刚才取消了管理员授权弹窗，或安全/企业加密软件拦截了目录写入。$\r$\n$\r$\n请确认授予管理员权限（或右键安装包「以管理员身份运行」/ 检查安全软件拦截），然后点击「重试」继续安装；或点击「取消」中止安装。"
        ${Else}
          StrCpy $R7 "Insufficient permissions to write to the BoomFlow install folder:$\r$\n$\r$\n$R6$\r$\nThis usually happens when BoomFlow is installed in an Administrator-protected folder (e.g. C:\Program Files\BoomFlow), UAC elevation was declined, or security software blocked directory writes.$\r$\n$\r$\nPlease run the installer as Administrator (or allow access in security software) and click Retry, or click Cancel to abort."
        ${EndIf}
      !endif
    ${ElseIf} $R8 = 2
      ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
        StrCpy $R7 "检测到安全/杀毒软件拦截了 BoomFlow 安装目录中的文件访问：$\r$\n$\r$\n$R6$\r$\n请将 BoomFlow 安装目录（$INSTDIR）添加到杀毒软件白名单/排除项后，点击「重试」继续；或点击「取消」中止。"
      ${Else}
        StrCpy $R7 "Antivirus or security software blocked access to BoomFlow files:$\r$\n$\r$\n$R6$\r$\nPlease add the BoomFlow install folder ($INSTDIR) to your antivirus exclusions and click Retry, or click Cancel to abort."
      ${EndIf}
    ${Else}
      !if ${isUninstall} == 1
        ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
          StrCpy $R7 "检测到以下 Cadence 软件或桥接进程正在运行（或文件被占用）：$\r$\n$\r$\n$R5$\r$\n它们会占用 BoomFlow 安装目录中的桥接程序（boomflow_bridge_server.exe）或元件库文件，导致卸载无法清理干净或弹出文件占用报错。$\r$\n$\r$\n请先保存当前设计并关闭上述软件（若窗口已关闭仍提示，请检查任务管理器「详细信息」中是否有残留进程），然后点击「重试」继续卸载；或点击「取消」中止卸载。"
        ${Else}
          StrCpy $R7 "The following Cadence application(s), bridge process(es), or locked file(s) were detected:$\r$\n$\r$\n$R5$\r$\nThey lock files inside the BoomFlow install directory (such as boomflow_bridge_server.exe or OFF-PAGE.OLB), preventing a clean uninstall.$\r$\n$\r$\nPlease save your work and close the application(s) above (also check Task Manager Details for background/elevated processes), then click Retry to continue, or Cancel to abort."
        ${EndIf}
      !else
        ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
          StrCpy $R7 "检测到以下 Cadence 软件或桥接进程正在运行（或文件被占用）：$\r$\n$\r$\n$R5$\r$\n它们会占用 BoomFlow 安装目录中的桥接程序（boomflow_bridge_server.exe）或元件库文件，直接继续安装会触发文件占用报错。$\r$\n$\r$\n请先保存当前设计并关闭上述软件（若窗口已关闭仍提示，请检查任务管理器「详细信息」中是否有残留或管理员权限进程），然后点击「重试」继续安装；或点击「取消」中止安装。"
        ${Else}
          StrCpy $R7 "The following Cadence application(s), bridge process(es), or locked file(s) were detected:$\r$\n$\r$\n$R5$\r$\nThey lock files inside the BoomFlow install directory (such as boomflow_bridge_server.exe or OFF-PAGE.OLB), which causes file-in-use errors during installation.$\r$\n$\r$\nPlease save your work and close the application(s) above (also check Task Manager Details for background/elevated processes), then click Retry to continue, or Cancel to abort."
        ${EndIf}
      !endif
    ${EndIf}

    IfSilent bf_cadence_silent_${bfUid} 0
    MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "$R7" IDRETRY bf_cadence_retry_${bfUid}
    Goto bf_cadence_abort_${bfUid}

  bf_cadence_retry_${bfUid}:
    ; If user clicks Retry on a permission error, allow one fresh UAC elevation attempt.
    !if ${isUninstall} == 0
      ${If} $R8 = 3
        StrCpy $BoomFlowElevationTried 0
      ${EndIf}
    !endif
    Goto bf_cadence_check_${bfUid}

  bf_cadence_silent_${bfUid}:
    System::Call 'kernel32::AttachConsole(i -1)i.r0'
    ${If} $0 <> 0
      System::Call 'kernel32::GetStdHandle(i -11)i.r0'
      ${If} $R8 = 3
        FileWrite $0 "BoomFlow setup aborted: insufficient write permissions:$\r$\n$R6"
      ${ElseIf} $R8 = 2
        FileWrite $0 "BoomFlow setup aborted: antivirus software blocked access:$\r$\n$R6"
      ${Else}
        FileWrite $0 "BoomFlow setup aborted: files locked or Cadence/bridge running:$\r$\n$R5"
      ${EndIf}
    ${EndIf}

  bf_cadence_abort_${bfUid}:
    ; Restore any read-only attributes cleared before aborting preflight
    !if ${isUninstall} == 1
      Call un.BoomFlowRestoreReadOnlyAttrs
    !else
      Call BoomFlowRestoreReadOnlyAttrs
    !endif
    Pop $R9
    Pop $R8
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    Pop $2
    Pop $1
    Pop $0
    Abort

  bf_cadence_done_${bfUid}:
    Pop $R9
    Pop $R8
    Pop $R7
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
    Pop $2
    Pop $1
    Pop $0
    !undef bfUid
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $BoomFlowMainExeName "${MAINBINARYNAME}.exe"
  !insertmacro BoomFlowEnsureAsciiInstallPath
  !insertmacro BoomFlowEnsureCadenceUnlocked 0
  Call BoomFlowLockRuntime
  Call BoomFlowBackupExistingInstall
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !define bfPostUid ${__LINE__}
  Push $0
  Push $1
  Push $2
  Push $R0
  Push $R1
  Push $R2

  StrCpy $R0 ""
  StrCpy $R1 0

  ; 1) Verify main executable exists and is non-empty
  !insertmacro BoomFlowVerifyFileExactSize "$INSTDIR\${MAINBINARYNAME}.exe" -1 $R0 $R1
  ${If} $R1 = 0
    ; 2) Verify every staged Cadence resource exists and matches its exact expected byte size
    !insertmacro BoomFlowVerifyStagedResources $R0 $R1
  ${EndIf}

  ; Commit only a verified runtime. Any failure uses the same rollback path as extraction.
  !ifdef BOOMFLOW_STAGED_RUNTIME_ID
    ${If} $R1 = 0
      StrCpy $R0 "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\.complete"
      ClearErrors
      FileOpen $0 "$R0" w
      ${If} ${Errors}
        StrCpy $R1 3
      ${Else}
        FileWrite $0 "${BOOMFLOW_STAGED_RUNTIME_ID}$\r$\n"
        ${If} ${Errors}
          StrCpy $R1 3
        ${EndIf}
        FileClose $0
      ${EndIf}
      ${If} $R1 = 0
        StrCpy $0 "$INSTDIR\Cadence\current.next.txt"
        StrCpy $1 "$INSTDIR\Cadence\current.txt"
        ; MOVEFILE_REPLACE_EXISTING. Never delete the previous pointer to force a rename.
        System::Call 'kernel32::MoveFileExW(w r0, w r1, i 1) i.r2'
        ${If} $2 = 0
          StrCpy $R0 $1
          StrCpy $R1 3
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !endif

  ${If} $R1 <> 0
    ; Partial or corrupted install detected: roll back to pre-install snapshot and abort so
    ; .onInstSuccess does NOT relaunch a half-updated binary.
    Call BoomFlowRestoreBackup
    Call BoomFlowRestoreReadOnlyAttrs
    IfSilent bf_post_silent_${bfPostUid} 0
    ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
      StrCpy $R2 "安装完整性校验失败（文件缺失或未能覆盖更新）：$\r$\n$\r$\n$R0$\r$\n$\r$\n已自动恢复旧版本文件并中止本次安装。请检查磁盘空间、杀毒软件隔离记录或文件占用后重试。"
    ${Else}
      StrCpy $R2 "Installation integrity verification failed (file missing or failed to overwrite):$\r$\n$\r$\n$R0$\r$\n$\r$\nPrevious files have been restored and setup was aborted. Check disk space, antivirus quarantine, or file locks and retry."
    ${EndIf}
    MessageBox MB_ICONSTOP|MB_OK "$R2"
    Goto bf_post_abort_${bfPostUid}

    bf_post_silent_${bfPostUid}:
      System::Call 'kernel32::AttachConsole(i -1)i.r0'
      ${If} $0 <> 0
        System::Call 'kernel32::GetStdHandle(i -11)i.r0'
        FileWrite $0 "BoomFlow setup aborted: post-install integrity verification failed for $R0 (code $R1); rolled back previous files.$\r$\n"
      ${EndIf}

    bf_post_abort_${bfPostUid}:
      Pop $R2
      Pop $R1
      Pop $R0
      Pop $2
      Pop $1
      Pop $0
      Abort
  ${EndIf}

  Call BoomFlowUnlockRuntime

  ; Integrity verified and pointer flipped: clean up rollback backup and clear RO tracker
  ${If} $BoomFlowBackupDir != ""
    RMDir /r "$BoomFlowBackupDir"
    StrCpy $BoomFlowBackupDir ""
  ${EndIf}
  StrCpy $BoomFlowClearedRoFiles ""

  ; 4) Immediately clean up any unlocked old runtime directories and legacy flat v0.4.x files
  ;    while the installer holds the right permissions (including elevated Program Files installs).
  ;    Any runtime still leased by an open Cadence session is skipped safely and cleaned right
  ;    after the restarted BoomFlow hot-migrates that session.
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --cleanup-cadence-runtimes "$INSTDIR"' $R0
  ${EndIf}

  Pop $R2
  Pop $R1
  Pop $R0
  Pop $2
  Pop $1
  Pop $0
  !undef bfPostUid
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
      bf_uninst_cleanup_retry:
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cleanup "$INSTDIR"' $R0
      ${If} $R0 <> 0
        ${If} $LANGUAGE == 2052 ; LANG_SIMPCHINESE
          DetailPrint "警告：部分 Cadence 启动钩子未能自动清理（退出码 $R0），残留清单已保留供重试。"
          StrCpy $R1 "部分 Cadence 启动钩子未能自动清理（例如 allegro.ilinit 或 boomflow_autoload.tcl 为只读或被占用）。$\r$\n$\r$\n点击「重试」再次尝试清理，或点击「取消」跳过并继续卸载（残留清单已保留，可稍后手动清理）。"
        ${Else}
          DetailPrint "Warning: some Cadence hooks could not be removed automatically (exit code $R0); failed paths retained for retry."
          StrCpy $R1 "Some Cadence startup hooks could not be removed (for example, read-only or locked allegro.ilinit / boomflow_autoload.tcl).$\r$\n$\r$\nClick Retry to try again, or Cancel to continue uninstalling (failed paths are kept in the manifest)."
        ${EndIf}
        IfSilent bf_uninst_cleanup_done 0
        ${If} $PassiveMode <> 1
          MessageBox MB_ICONEXCLAMATION|MB_RETRYCANCEL "$R1" IDRETRY bf_uninst_cleanup_retry
        ${EndIf}
      ${EndIf}
      bf_uninst_cleanup_done:
    ${EndIf}

    ; Use the same ownership checks as OTA. Leave unrelated files for their owner.
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --cleanup-cadence-runtimes "$INSTDIR"' $R0
    ${EndIf}
    Delete "$INSTDIR\Cadence\current.txt"
    Delete "$INSTDIR\Cadence\current.next.txt"
    !ifdef BOOMFLOW_STAGED_RUNTIME_ID
      Delete "$INSTDIR\Cadence\runtime\${BOOMFLOW_STAGED_RUNTIME_ID}\Cadence\.complete"
    !endif
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Delete "$INSTDIR\Cadence\current.txt"
    Delete "$INSTDIR\Cadence\current.next.txt"
    Delete "$INSTDIR\Cadence\allegro\boomflow_bridge.il"
    Delete "$INSTDIR\Cadence\capture\capture_bridge.tcl"
    Delete "$INSTDIR\Cadence\capture\OFF-PAGE.OLBlck"
    RMDir "$INSTDIR\Cadence\runtime"
    RMDir "$INSTDIR\Cadence\allegro\form"
    RMDir "$INSTDIR\Cadence\allegro\tools"
    RMDir "$INSTDIR\Cadence\allegro"
    RMDir "$INSTDIR\Cadence\capture\tools"
    RMDir "$INSTDIR\Cadence\capture"
    RMDir "$INSTDIR\Cadence"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
