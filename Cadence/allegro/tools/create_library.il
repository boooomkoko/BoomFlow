; ============================================================================
; BoomFlow - Footprint (Package Symbol) Generation via .scr Scripts
; ============================================================================
;
; Uses Allegro's native script recording (.scr) format — the same approach
; used by SamacSys / Ultra Librarian for professional footprint generation.
;
; Main entry point: boomflow_CreateFootprint
;   1. Generates padstack .scr file(s) → run via  pad_designer -s
;   2. Generates footprint .scr file    → run via  allegro -s
;   3. Generates BuildFootprint.bat     → orchestrates pad_designer + allegro
;   4. Executes the .bat via shell()
;
; Pin arrangement types:
;   "dual"  - Two columns (left/right), e.g. SOIC, SSOP
;   "quad"  - Four sides, counter-clockwise, e.g. QFP, LQFP
;   "grid"  - NxN BGA-style grid, e.g. BGA, LGA
; ============================================================================


; ---------------------------------------------------------------------------
; Helper: build a SamacSys-style padstack name from dimensions in mm
;   e.g. 0.85 x 0.25  →  "r85_25"  (height_width in 0.01 mm units)
; ---------------------------------------------------------------------------
procedure( _bfPadName(heightMm widthMm)
let((h w)
    h = round(heightMm * 100)
    w = round(widthMm  * 100)
    sprintf(nil "r%d_%d" h w)
))


; ---------------------------------------------------------------------------
; Helper: write one padstack .scr file
;   geometry: "Rectangle" | "Square" | "Circle"
;   plating:  "Non-Plated" | "Plated"
; ---------------------------------------------------------------------------
procedure( _bfWritePadstackScr(filePath padName widthMm heightMm geometry plating)
let((port)
    port = outfile(filePath)
    unless(port
        printf(">>CreateFootprint ERROR: cannot write padstack scr %s\n" filePath)
        return(nil)
    )

    fprintf(port "setwindow Form.padedit\n")
    fprintf(port "pse_new\n")
    fprintf(port "fillin \"%s.pad\"\n" padName)
    fprintf(port "FORM padedit units Millimeter\n")
    fprintf(port "FORM padedit layers\n")
    fprintf(port "FORM padedit grid row 1\n")
    fprintf(port "FORM padedit geometry %s\n" geometry)
    fprintf(port "FORM padedit width %.4f\n" widthMm)
    fprintf(port "FORM padedit height %.4f\n" heightMm)
    fprintf(port "FORM padedit x_offset 0\n")
    fprintf(port "FORM padedit y_offset 0\n")
    fprintf(port "FORM padedit geometry_th Null\n")
    fprintf(port "FORM padedit geometry_ant Null\n")
    fprintf(port "FORM padedit single YES\n")
    fprintf(port "FORM padedit plating %s\n" plating)
    fprintf(port "pse_save_as\n")
    fprintf(port "fillin \"%s.pad\"\n" padName)
    fprintf(port "exit\n")

    close(port)
    printf(">>CreateFootprint: padstack scr written: %s\n" filePath)
    t
))


; ---------------------------------------------------------------------------
; Main procedure
; ---------------------------------------------------------------------------
procedure( boomflow_CreateFootprint(
    packageType pinArrangement partName outputDir
    bodyLengthMm bodyWidthMm padLengthMm padWidthMm
    pitchMm padSpacingMm pinCount soldermaskExpansionMm
    hasExposedPad exposedPadLengthMm exposedPadWidthMm
    pinsJson @optional toolsBinDir)
let((nPins positions nPerSide leftCount rightCount nCols nRows startX startY leftStartY rightStartY
     i x y col row
     padName epPadName padGeom epGeom
     padScrPath epScrPath fpScrPath batPath draPath
     port batPort
     canvasW canvasH
     ax1 ay1 ax2 ay2 chamfer
     courtyardMargin cx1 cy1 cx2 cy2
     pinNum pinX pinY pinRot
     textBlock padDesignerCmd allegroCmd)

    ; --- Parameter coercion (strings from bridge → numbers) -----------------
    when(stringp(bodyLengthMm)  bodyLengthMm  = atof(bodyLengthMm))
    when(stringp(bodyWidthMm)   bodyWidthMm   = atof(bodyWidthMm))
    when(stringp(padLengthMm)   padLengthMm   = atof(padLengthMm))
    when(stringp(padWidthMm)    padWidthMm    = atof(padWidthMm))
    when(stringp(pitchMm)       pitchMm       = atof(pitchMm))
    when(stringp(padSpacingMm)  padSpacingMm  = atof(padSpacingMm))
    when(stringp(pinCount)      pinCount      = atoi(pinCount))
    when(stringp(soldermaskExpansionMm) soldermaskExpansionMm = atof(soldermaskExpansionMm))
    when(stringp(hasExposedPad) hasExposedPad = atoi(hasExposedPad))
    when(stringp(exposedPadLengthMm) exposedPadLengthMm = atof(exposedPadLengthMm))
    when(stringp(exposedPadWidthMm)  exposedPadWidthMm  = atof(exposedPadWidthMm))

    ; --- Validate required inputs ------------------------------------------
    unless(partName && partName != ""
        printf(">>CreateFootprint failed: partName is empty.\n")
        return(nil)
    )
    unless(outputDir && outputDir != "" && isDir(outputDir)
        printf(">>CreateFootprint failed: outputDir invalid: %L\n" outputDir)
        return(nil)
    )
    unless(pinCount && pinCount > 0
        printf(">>CreateFootprint failed: pinCount must be > 0.\n")
        return(nil)
    )

    nPins = pinCount
    unless(pinArrangement && pinArrangement != ""
        pinArrangement = "dual"
    )

    ; ======================================================================
    ; 1. Generate padstack .scr files
    ; ======================================================================

    ; Signal pad
    padName = _bfPadName(padLengthMm padWidthMm)
    padGeom = if(padLengthMm == padWidthMm "Square" "Rectangle")
    padScrPath = sprintf(nil "%s/%s_pad.scr" outputDir padName)
    _bfWritePadstackScr(padScrPath padName padWidthMm padLengthMm padGeom "Non-Plated")

    ; Exposed / thermal pad (optional)
    epPadName = nil
    epScrPath = nil
    when(hasExposedPad && hasExposedPad != 0 && exposedPadLengthMm > 0 && exposedPadWidthMm > 0
        epPadName = _bfPadName(exposedPadLengthMm exposedPadWidthMm)
        epGeom = if(exposedPadLengthMm == exposedPadWidthMm "Square" "Rectangle")
        epScrPath = sprintf(nil "%s/%s_pad.scr" outputDir epPadName)
        ; Only write if different from signal pad
        unless(epPadName == padName
            _bfWritePadstackScr(epScrPath epPadName exposedPadWidthMm exposedPadLengthMm epGeom "Non-Plated")
        )
    )

    ; ======================================================================
    ; 2. Calculate pad positions (all in mm)
    ; ======================================================================
    positions = nil

    cond(
        (pinArrangement == "dual"
            leftCount = round((nPins + 1) / 2.0)
            rightCount = nPins - leftCount
            leftStartY = (leftCount - 1) * pitchMm / 2.0
            rightStartY = (rightCount - 1) * pitchMm / 2.0
            for(i 1 leftCount
                y = leftStartY - (i - 1) * pitchMm
                x = 0 - padSpacingMm / 2.0
                positions = cons(list(i x y 90) positions)          ; left side
            )
            for(i 1 rightCount
                y = 0 - rightStartY + (i - 1) * pitchMm
                x = padSpacingMm / 2.0
                positions = cons(list(leftCount + i x y 90) positions)  ; right side
            )
        )
        (pinArrangement == "quad"
            nPerSide = nPins / 4
            startY = (nPerSide - 1) * pitchMm / 2.0
            startX = (nPerSide - 1) * pitchMm / 2.0
            ; Left side (pins 1..nPerSide)
            for(i 1 nPerSide
                y = startY - (i - 1) * pitchMm
                x = 0 - padSpacingMm / 2.0
                positions = cons(list(i x y 90) positions)
            )
            ; Bottom side (pins nPerSide+1..2*nPerSide)
            for(i 1 nPerSide
                x = 0 - startX + (i - 1) * pitchMm
                y = 0 - padSpacingMm / 2.0
                positions = cons(list(nPerSide + i x y 180) positions)
            )
            ; Right side (pins 2*nPerSide+1..3*nPerSide)
            for(i 1 nPerSide
                y = 0 - startY + (i - 1) * pitchMm
                x = padSpacingMm / 2.0
                positions = cons(list(2 * nPerSide + i x y 90) positions)
            )
            ; Top side (pins 3*nPerSide+1..4*nPerSide)
            for(i 1 nPerSide
                x = startX - (i - 1) * pitchMm
                y = padSpacingMm / 2.0
                positions = cons(list(3 * nPerSide + i x y 180) positions)
            )
        )
        (pinArrangement == "grid"
            nCols = round(sqrt(float(nPins)))
            nRows = nCols
            when(nCols * nRows < nPins nCols = nCols + 1)
            when(nCols * nRows < nPins nRows = nRows + 1)
            startX = (nCols - 1) * pitchMm / 2.0
            startY = (nRows - 1) * pitchMm / 2.0
            i = 0
            for(row 0 nRows - 1
                for(col 0 nCols - 1
                    i = i + 1
                    when(i <= nPins
                        x = 0 - startX + col * pitchMm
                        y = startY - row * pitchMm
                        positions = cons(list(i x y 0) positions)
                    )
                )
            )
        )
    )

    positions = reverse(positions)

    ; ======================================================================
    ; 3. Generate footprint .scr file
    ; ======================================================================

    fpScrPath = sprintf(nil "%s/%s_footprint.scr" outputDir partName)
    port = outfile(fpScrPath)
    unless(port
        printf(">>CreateFootprint ERROR: cannot write footprint scr %s\n" fpScrPath)
        return(nil)
    )

    ; Canvas size (generous, in mils for prmed — Allegro needs this in mils
    ; even when units are set to mm for actual geometry)
    canvasW = round((bodyLengthMm + padSpacingMm + 10) * 40)
    canvasH = round((bodyWidthMm  + padSpacingMm + 10) * 40)
    when(canvasW < 1000 canvasW = 1000)
    when(canvasH < 1000 canvasH = 1000)

    ; --- Header: create new package symbol ---
    fprintf(port "setwindow pcb\n")
    fprintf(port "set orcad_no_new_design_form\n")
    fprintf(port "new\n")
    fprintf(port "newdrawfillin \"%s.dra\" \"Package Symbol\"\n" partName)
    fprintf(port "prmed\n")
    fprintf(port "setwindow Form.prmedit\n")
    fprintf(port "FORM prmedit design\n")
    fprintf(port "FORM prmedit type Package\n")
    fprintf(port "FORM prmedit units Millimeter\n")
    fprintf(port "FORM prmedit accuracy 4\n")
    fprintf(port "FORM prmedit width %d\n" canvasW)
    fprintf(port "FORM prmedit height %d\n" canvasH)
    fprintf(port "FORM prmedit apply\n")
    fprintf(port "FORM prmedit done\n")
    fprintf(port "setwindow pcb\n")
    fprintf(port "\n")

    ; --- Place pins ---
    foreach(pos positions
        pinNum = car(pos)
        pinX   = cadr(pos)
        pinY   = caddr(pos)
        pinRot = cadddr(pos)

        fprintf(port "Add Pin\n")
        fprintf(port "setwindow Form.mini\n")
        fprintf(port "FORM mini offsetx 0.00\n")
        fprintf(port "FORM mini offsety 0.00\n")
        fprintf(port "FORM mini rotate_pin %d\n" pinRot)
        fprintf(port "Add Pin\n")
        fprintf(port "setwindow Form.mini\n")
        fprintf(port "FORM mini pad_name %s\n" padName)
        fprintf(port "FORM mini next_pin_number %d\n" pinNum)
        fprintf(port "setwindow pcb\n")
        fprintf(port "pick %.4f %.4f\n" pinX pinY)
        fprintf(port "done\n")
        fprintf(port "\n")
    )

    ; --- Exposed pad ---
    when(epPadName
        fprintf(port "Add Pin\n")
        fprintf(port "setwindow Form.mini\n")
        fprintf(port "FORM mini offsetx 0.00\n")
        fprintf(port "FORM mini offsety 0.00\n")
        fprintf(port "FORM mini rotate_pin 0\n")
        fprintf(port "Add Pin\n")
        fprintf(port "setwindow Form.mini\n")
        fprintf(port "FORM mini pad_name %s\n" epPadName)
        fprintf(port "FORM mini next_pin_number %d\n" nPins + 1)
        fprintf(port "setwindow pcb\n")
        fprintf(port "pick 0.0000 0.0000\n")
        fprintf(port "done\n")
        fprintf(port "\n")
    )

    ; --- REF DES label ---
    textBlock = 3
    when(bodyWidthMm < 3.0 textBlock = 2)
    when(bodyWidthMm < 1.5 textBlock = 1)

    fprintf(port "Label refdes\n")
    fprintf(port "setwindow Form.mini\n")
    fprintf(port "FORM mini class REF DES\n")
    fprintf(port "FORM mini subclass SILKSCREEN_TOP\n")
    fprintf(port "FORM mini text_block %d\n" textBlock)
    fprintf(port "FORM mini text_justification Center\n")
    fprintf(port "setwindow pcb\n")
    fprintf(port "pick 0 %.4f\n" bodyWidthMm / 2.0 + 1.0)
    fprintf(port "Text %s*\n" partName)
    fprintf(port "done\n")
    fprintf(port "\n")

    ; --- ASSEMBLY_TOP outline (body rectangle) ---
    ax1 = 0 - bodyLengthMm / 2.0
    ay1 = 0 - bodyWidthMm  / 2.0
    ax2 = bodyLengthMm / 2.0
    ay2 = bodyWidthMm  / 2.0

    ; Pin-1 chamfer on top-left corner
    chamfer = min(bodyLengthMm bodyWidthMm) * 0.1
    when(chamfer < 0.15 chamfer = 0.15)
    when(chamfer > 0.5  chamfer = 0.5)

    fprintf(port "Add Line\n")
    fprintf(port "setwindow Form.mini\n")
    fprintf(port "FORM mini class PACKAGE GEOMETRY\n")
    fprintf(port "FORM mini subclass ASSEMBLY_TOP\n")
    fprintf(port "FORM mini line_width 0.1\n")
    fprintf(port "setwindow pcb\n")
    ; Start from chamfered corner (top-left), go clockwise
    fprintf(port "pick %.4f %.4f\n" ax1 + chamfer  ay2)          ; top-left after chamfer
    fprintf(port "pick %.4f %.4f\n" ax2 ay2)                     ; top-right
    fprintf(port "pick %.4f %.4f\n" ax2 ay1)                     ; bottom-right
    fprintf(port "pick %.4f %.4f\n" ax1 ay1)                     ; bottom-left
    fprintf(port "pick %.4f %.4f\n" ax1 ay2 - chamfer)           ; left side up to chamfer
    fprintf(port "pick %.4f %.4f\n" ax1 + chamfer  ay2)          ; close chamfer
    fprintf(port "done\n")
    fprintf(port "\n")

    ; --- SILKSCREEN_TOP outline ---
    ; Draw silkscreen lines that don't overlap pads (simplified: full rectangle
    ; offset slightly from body)
    fprintf(port "Add Line\n")
    fprintf(port "setwindow Form.mini\n")
    fprintf(port "FORM mini class PACKAGE GEOMETRY\n")
    fprintf(port "FORM mini subclass SILKSCREEN_TOP\n")
    fprintf(port "FORM mini line_width 0.15\n")
    fprintf(port "setwindow pcb\n")
    fprintf(port "pick %.4f %.4f\n" ax1 - 0.1  ay2 + 0.1)
    fprintf(port "pick %.4f %.4f\n" ax2 + 0.1  ay2 + 0.1)
    fprintf(port "pick %.4f %.4f\n" ax2 + 0.1  ay1 - 0.1)
    fprintf(port "pick %.4f %.4f\n" ax1 - 0.1  ay1 - 0.1)
    fprintf(port "pick %.4f %.4f\n" ax1 - 0.1  ay2 + 0.1)
    fprintf(port "done\n")
    fprintf(port "\n")

    ; --- Pin-1 marker on silkscreen (small line/tick at pin 1) ---
    fprintf(port "Add Line\n")
    fprintf(port "setwindow Form.mini\n")
    fprintf(port "FORM mini class PACKAGE GEOMETRY\n")
    fprintf(port "FORM mini subclass SILKSCREEN_TOP\n")
    fprintf(port "FORM mini line_width 0.2\n")
    fprintf(port "setwindow pcb\n")
    fprintf(port "pick %.4f %.4f\n" ax1 - 0.3  ay2 + 0.1)
    fprintf(port "pick %.4f %.4f\n" ax1 - 0.3  ay2 - chamfer - 0.2)
    fprintf(port "done\n")
    fprintf(port "\n")

    ; --- PLACE_BOUND_TOP outline (courtyard) ---
    courtyardMargin = 0.25
    cx1 = ax1 - padLengthMm / 2.0 - courtyardMargin
    cy1 = ay1 - courtyardMargin
    cx2 = ax2 + padLengthMm / 2.0 + courtyardMargin
    cy2 = ay2 + courtyardMargin
    ; Ensure place bound covers pads on all sides for dual/quad
    when(pinArrangement == "dual" || pinArrangement == "quad"
        cx1 = min(cx1  0 - padSpacingMm / 2.0 - padLengthMm / 2.0 - courtyardMargin)
        cx2 = max(cx2  padSpacingMm / 2.0 + padLengthMm / 2.0 + courtyardMargin)
        cy1 = min(cy1  0 - bodyWidthMm / 2.0 - courtyardMargin)
        cy2 = max(cy2  bodyWidthMm / 2.0 + courtyardMargin)
    )

    fprintf(port "Add Line\n")
    fprintf(port "setwindow Form.mini\n")
    fprintf(port "FORM mini class PACKAGE GEOMETRY\n")
    fprintf(port "FORM mini subclass PLACE_BOUND_TOP\n")
    fprintf(port "FORM mini line_width 0.05\n")
    fprintf(port "setwindow pcb\n")
    fprintf(port "pick %.4f %.4f\n" cx1 cy1)
    fprintf(port "pick %.4f %.4f\n" cx2 cy1)
    fprintf(port "pick %.4f %.4f\n" cx2 cy2)
    fprintf(port "pick %.4f %.4f\n" cx1 cy2)
    fprintf(port "pick %.4f %.4f\n" cx1 cy1)
    fprintf(port "done\n")
    fprintf(port "\n")

    ; --- Save symbol ---
    fprintf(port "Create Symbol\n")
    fprintf(port "fillin \"%s\"\n" partName)
    fprintf(port "save_as\n")
    fprintf(port "fillin \"%s\"\n" partName)
    fprintf(port "exit\n")

    close(port)
    printf(">>CreateFootprint: footprint scr written: %s\n" fpScrPath)

    ; ======================================================================
    ; 4. Generate BuildFootprint.bat
    ; ======================================================================

    batPath = sprintf(nil "%s/BuildFootprint.bat" outputDir)
    batPort = outfile(batPath)
    unless(batPort
        printf(">>CreateFootprint ERROR: cannot write bat %s\n" batPath)
        return(nil)
    )

    fprintf(batPort "@echo off\n")
    fprintf(batPort "cd /d \"%s\"\n" outputDir)
    fprintf(batPort "\n")

    ; Build executable commands from toolsBinDir passed by IPC handler
    ; toolsBinDir comes from the allegroExe setting (e.g. "C:/Cadence/SPB_17.4/tools/bin")
    ; Note: In 17.2 the padstack editor is "padstack_editor", in 17.4+ it's "pad_designer"
    padDesignerCmd = "pad_designer"
    allegroCmd = "allegro"
    when(toolsBinDir && stringp(toolsBinDir) && toolsBinDir != ""
        allegroCmd = sprintf(nil "%s/allegro" toolsBinDir)
        ; Check which padstack executable exists
        if(isFile(sprintf(nil "%s/pad_designer.exe" toolsBinDir)) then
            padDesignerCmd = sprintf(nil "%s/pad_designer" toolsBinDir)
        else
            padDesignerCmd = sprintf(nil "%s/padstack_editor" toolsBinDir)
        )
    )

    fprintf(batPort "echo [BoomFlow] Building footprint %s ...\n" partName)
    fprintf(batPort "\n")

    ; Padstack creation
    fprintf(batPort "echo [BoomFlow] Creating signal padstack %s ...\n" padName)
    fprintf(batPort "\"%s\" -s \"%s_pad.scr\"\n" padDesignerCmd padName)
    fprintf(batPort "if errorlevel 1 (\n")
    fprintf(batPort "  echo [BoomFlow] ERROR: pad_designer failed for %s\n" padName)
    fprintf(batPort "  exit /b 1\n")
    fprintf(batPort ")\n")
    fprintf(batPort "\n")

    ; Exposed pad padstack (if different from signal pad)
    when(epPadName && epPadName != padName
        fprintf(batPort "echo [BoomFlow] Creating exposed padstack %s ...\n" epPadName)
        fprintf(batPort "\"%s\" -s \"%s_pad.scr\"\n" padDesignerCmd epPadName)
        fprintf(batPort "if errorlevel 1 (\n")
        fprintf(batPort "  echo [BoomFlow] ERROR: pad_designer failed for %s\n" epPadName)
        fprintf(batPort "  exit /b 1\n")
        fprintf(batPort ")\n")
        fprintf(batPort "\n")
    )

    ; Footprint creation
    fprintf(batPort "echo [BoomFlow] Creating footprint %s ...\n" partName)
    fprintf(batPort "\"%s\" -s \"%s_footprint.scr\"\n" allegroCmd partName)
    fprintf(batPort "if errorlevel 1 (\n")
    fprintf(batPort "  echo [BoomFlow] ERROR: allegro failed for %s\n" partName)
    fprintf(batPort "  exit /b 1\n")
    fprintf(batPort ")\n")
    fprintf(batPort "\n")
    fprintf(batPort "echo [BoomFlow] Footprint %s built successfully.\n" partName)

    close(batPort)
    printf(">>CreateFootprint: bat written: %s\n" batPath)

    ; ======================================================================
    ; 5. Execute the .bat
    ; ======================================================================

    printf(">>CreateFootprint: executing BuildFootprint.bat ...\n")
    shell(sprintf(nil "cmd /c call \"%s\"" batPath))

    ; ======================================================================
    ; 6. Return the expected .dra path
    ; ======================================================================

    draPath = sprintf(nil "%s/%s.dra" outputDir partName)
    unless(isFile(draPath)
        printf(">>CreateFootprint failed: .dra not found after build: %s\n" draPath)
        return(nil)
    )
    printf(">>CreateFootprint: completed for '%s'.\n" partName)
    printf(">>CreateFootprint: expected .dra: %s\n" draPath)
    draPath
)
)
