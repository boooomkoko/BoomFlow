; =============================================================================
; BoomFlow Interactive HTML BOM (iBOM) Exporter for Cadence Allegro PCB Editor
; Ported & enhanced from exportJson.il (InteractiveHtmlBom spec_version 1)
; Compatible with Allegro SPB 16.6 / 17.2 / 17.4 / 22.1 / 23.1 / 24.1
; All coordinates normalized to millimeters (mm), Y-down (iBOM convention).
; =============================================================================

procedure( boomflow_ibom_esc(str)
    let((s)
        s = or(str "")
        unless(stringp(s) s = sprintf(nil "%L" s))
        rexCompile("\\\\")
        s = rexReplace(s "\\\\\\\\" 0)
        rexCompile("\"")
        s = rexReplace(s "\\\\\"" 0)
        rexCompile("\r")
        s = rexReplace(s "" 0)
        rexCompile("\n")
        s = rexReplace(s "\\\\n" 0)
        rexCompile("\t")
        s = rexReplace(s "\\\\t" 0)
        s
    )
)

procedure( boomflow_ibom_wStr(port str)
    fprintf(port "\"%s\"" boomflow_ibom_esc(str))
)

procedure( boomflow_ibom_fmt(v)
    let((fv r s)
        fv = if(numberp(v) then float(v) else 0.0)
        if(abs(fv) > 1000000.0 then
            s = sprintf(nil "%.3f" fv)
        else
            r = round(fv * 1000.0) / 1000.0
            when(r == -0.0 r = 0.0)
            s = sprintf(nil "%.3f" r)
        )
        rexCompile("0+$")
        s = rexReplace(s "" 1)
        rexCompile("\\.$")
        s = rexReplace(s "" 1)
        if(s == "-0" || s == "" then "0" else s)
    )
)

procedure( boomflow_ibom_toMm()
    let((u name)
        u = axlDBGetDesignUnits()
        name = lowerCase(or(car(u) "mils"))
        cond(
            (name == "millimeters" 1.0)
            (name == "mils" 0.0254)
            (name == "inches" 25.4)
            (name == "microns" 0.001)
            (name == "centimeters" 10.0)
            (t 0.0254)
        )
    )
)

procedure( boomflow_ibom_unitName()
    let((u)
        u = axlDBGetDesignUnits()
        or(car(u) "mils")
    )
)

procedure( boomflow_ibom_rotateVec(point angleDeg)
    let((rad c s x y)
        rad = axlDegToRad(float(or(angleDeg 0.0)))
        c = cos(rad)
        s = sin(rad)
        x = float(car(point)) * c - float(cadr(point)) * s
        y = float(car(point)) * s + float(cadr(point)) * c
        list(x y)
    )
)

procedure( boomflow_ibom_formatDate()
    let((tm res day month year)
        res = errset(timeToTm(stringToTime(getCurrentTime())) nil)
        if(listp(res) && car(res) then
            tm = car(res)
            year = 1900 + tm->tm_year
            month = tm->tm_mon + 1
            day = tm->tm_mday
            sprintf(nil "%04d-%02d-%02d" year month day)
        else
            or(getCurrentTime() "")
        )
    )
)

; =============================================================================
; Geometry & SVG Path Helpers (all coords already in mm, Y-down)
; =============================================================================

procedure( boomflow_ibom_arcToSvgPath(isFirst xy startEnd isClockwise @optional (radius nil) (isCircle nil))
    let((start end xC yC dx dy startAngle endAngle sweepFlag dAngle largeArcFlag midX midY res)
        start = car(startEnd)
        end = cadr(startEnd)
        xC = float(car(xy))
        yC = float(cadr(xy))

        dx = float(car(start)) - xC
        dy = (float(cadr(start)) - yC) * -1.0
        unless(radius && numberp(radius) && radius > 0.0
            radius = sqrt(dx * dx + dy * dy)
        )
        radius = float(radius)

        if(isCircle then
            midX = 2.0 * xC - float(car(start))
            midY = 2.0 * yC - float(cadr(start))
            sweepFlag = if(isClockwise "1" "0")
            res = sprintf(nil "M %s %s A %s %s 0 1 %s %s %s A %s %s 0 1 %s %s %s"
                boomflow_ibom_fmt(car(start)) boomflow_ibom_fmt(cadr(start))
                boomflow_ibom_fmt(radius) boomflow_ibom_fmt(radius) sweepFlag
                boomflow_ibom_fmt(midX) boomflow_ibom_fmt(midY)
                boomflow_ibom_fmt(radius) boomflow_ibom_fmt(radius) sweepFlag
                boomflow_ibom_fmt(car(start)) boomflow_ibom_fmt(cadr(start))
            )
        else
            startAngle = axlRadToDeg(atan2(dy dx))
            when(startAngle < 0.0 startAngle = startAngle + 360.0)

            dx = float(car(end)) - xC
            dy = (float(cadr(end)) - yC) * -1.0
            endAngle = axlRadToDeg(atan2(dy dx))
            when(endAngle < 0.0 endAngle = endAngle + 360.0)

            if(isClockwise then
                sweepFlag = "1"
                dAngle = if(startAngle > endAngle then startAngle - endAngle else startAngle + (360.0 - endAngle))
            else
                sweepFlag = "0"
                dAngle = if(startAngle > endAngle then endAngle + (360.0 - startAngle) else endAngle - startAngle)
            )
            largeArcFlag = if(dAngle > 180.0 "1" "0")

            if(isFirst then
                res = sprintf(nil "M %s %s A %s %s 0 %s %s %s %s"
                    boomflow_ibom_fmt(car(start)) boomflow_ibom_fmt(cadr(start))
                    boomflow_ibom_fmt(radius) boomflow_ibom_fmt(radius)
                    largeArcFlag sweepFlag
                    boomflow_ibom_fmt(car(end)) boomflow_ibom_fmt(cadr(end))
                )
            else
                res = sprintf(nil "A %s %s 0 %s %s %s %s"
                    boomflow_ibom_fmt(radius) boomflow_ibom_fmt(radius)
                    largeArcFlag sweepFlag
                    boomflow_ibom_fmt(car(end)) boomflow_ibom_fmt(cadr(end))
                )
            )
        )
        res
    )
)

procedure( boomflow_ibom_createSvgPath(segments scale)
    let((parts idx isFirst arcCenter xC yC r cw isCirc se p1 p2 prevX prevY needMove part)
        parts = tconc(nil nil)
        idx = 0
        prevX = nil
        prevY = nil
        foreach(seg segments
            isFirst = (idx == 0)
            idx = idx + 1
            cond(
                (seg->objType == "arc" && seg->xy && seg->startEnd
                    arcCenter = seg->xy
                    xC = float(car(arcCenter)) * scale
                    yC = -float(cadr(arcCenter)) * scale
                    r = float(or(seg->radius 0.0)) * scale
                    cw = seg->isClockwise
                    isCirc = seg->isCircle
                    se = seg->startEnd
                    p1 = list(float(caar(se)) * scale -float(cadar(se)) * scale)
                    p2 = list(float(caadr(se)) * scale -float(cadadr(se)) * scale)
                    needMove = isFirst || !prevX || abs(car(p1) - prevX) > 0.02 || abs(cadr(p1) - prevY) > 0.02
                    part = boomflow_ibom_arcToSvgPath(needMove list(xC yC) list(p1 p2) cw r isCirc)
                    tconc(parts part)
                    prevX = car(p2)
                    prevY = cadr(p2)
                )
                (seg->objType == "line" && seg->startEnd
                    se = seg->startEnd
                    p1 = list(float(caar(se)) * scale -float(cadar(se)) * scale)
                    p2 = list(float(caadr(se)) * scale -float(cadadr(se)) * scale)
                    needMove = isFirst || !prevX || abs(car(p1) - prevX) > 0.02 || abs(cadr(p1) - prevY) > 0.02
                    if(needMove then
                        part = sprintf(nil "M %s %s L %s %s"
                            boomflow_ibom_fmt(car(p1)) boomflow_ibom_fmt(cadr(p1))
                            boomflow_ibom_fmt(car(p2)) boomflow_ibom_fmt(cadr(p2)))
                    else
                        part = sprintf(nil "L %s %s"
                            boomflow_ibom_fmt(car(p2)) boomflow_ibom_fmt(cadr(p2)))
                    )
                    tconc(parts part)
                    prevX = car(p2)
                    prevY = cadr(p2)
                )
            )
        )
        if(cdr(car(parts)) then
            strcat(buildString(cdr(car(parts)) " ") " Z")
        else
            nil
        )
    )
)

procedure( boomflow_ibom_figureToSvgPath(figure xOffset yOffset rotation scale)
    let((segs parts nSeg idx seg ep x y endPt ac ax ay arcCtr cw prevSeg prevEp px py startPt isFirst isCirc part)
        segs = when(figure car(errset(axlPathGetPathSegs(car(figure)) nil)))
        if(!segs then
            nil
        else
            parts = tconc(nil nil)
            nSeg = length(segs)
            idx = 0
            foreach(seg segs
                isFirst = (idx == 0)
                idx = idx + 1
                ep = or(car(errset(axlPathSegGetEndPoint(seg) nil)) seg->_endPoint)
                when(ep
                    x = float(xCoord(ep)) * scale - xOffset
                    y = -float(yCoord(ep)) * scale - yOffset
                    endPt = boomflow_ibom_rotateVec(list(x y) rotation)
                    ac = or(car(errset(axlPathSegGetArcCenter(seg) nil)) seg->_arcCenter)
                    if(ac then
                        ax = float(xCoord(ac)) * scale - xOffset
                        ay = -float(yCoord(ac)) * scale - yOffset
                        arcCtr = boomflow_ibom_rotateVec(list(ax ay) rotation)
                        cw = or(seg->_arcClockwise car(errset(axlPathSegGetArcClockwise(seg) nil)))
                        prevSeg = if(isFirst then nthelem(nSeg segs) else nthelem(idx - 1 segs))
                        prevEp = or(car(errset(axlPathSegGetEndPoint(prevSeg) nil)) prevSeg->_endPoint)
                        px = float(xCoord(prevEp)) * scale - xOffset
                        py = -float(yCoord(prevEp)) * scale - yOffset
                        startPt = boomflow_ibom_rotateVec(list(px py) rotation)
                        isCirc = (abs(car(startPt) - car(endPt)) < 0.0001 && abs(cadr(startPt) - cadr(endPt)) < 0.0001 &&
                            (abs(car(arcCtr) - car(startPt)) > 0.0001 || abs(cadr(arcCtr) - cadr(startPt)) > 0.0001))
                        part = boomflow_ibom_arcToSvgPath(isFirst arcCtr list(startPt endPt) cw nil isCirc)
                        tconc(parts part)
                    else
                        part = sprintf(nil "%s %s %s"
                            if(isFirst "M" "L")
                            boomflow_ibom_fmt(car(endPt))
                            boomflow_ibom_fmt(cadr(endPt)))
                        tconc(parts part)
                    )
                )
            )
            if(cdr(car(parts)) then
                strcat(buildString(cdr(car(parts)) " ") " Z")
            else
                nil
            )
        )
    )
)

; =============================================================================
; Streaming Writers for Segments, Texts, Zones, Vias
; =============================================================================

procedure( boomflow_ibom_writeSeg(port seg overrideWidth scale isEtch firstFlag)
    let((w se x1 y1 x2 y2 xy xC yC r cw a1 a2 sA eA netName wrote)
        wrote = nil
        w = float(or(overrideWidth seg->width 0.1)) * scale
        when(w < 0.01 w = 0.05)
        cond(
            (seg->objType == "line" && seg->startEnd
                se = seg->startEnd
                x1 = float(caar(se)) * scale
                y1 = -float(cadar(se)) * scale
                x2 = float(caadr(se)) * scale
                y2 = -float(cadadr(se)) * scale
                unless(firstFlag fprintf(port ","))
                if(isEtch then
                    netName = or(when(seg->net seg->net->name) "")
                    fprintf(port "{\"net\":")
                    boomflow_ibom_wStr(port netName)
                    fprintf(port ",\"start\":[%s,%s],\"end\":[%s,%s],\"width\":%s}"
                        boomflow_ibom_fmt(x1) boomflow_ibom_fmt(y1)
                        boomflow_ibom_fmt(x2) boomflow_ibom_fmt(y2)
                        boomflow_ibom_fmt(w))
                else
                    fprintf(port "{\"type\":\"segment\",\"start\":[%s,%s],\"end\":[%s,%s],\"width\":%s}"
                        boomflow_ibom_fmt(x1) boomflow_ibom_fmt(y1)
                        boomflow_ibom_fmt(x2) boomflow_ibom_fmt(y2)
                        boomflow_ibom_fmt(w))
                )
                wrote = t
            )
            (seg->objType == "arc" && seg->xy
                xy = seg->xy
                xC = float(car(xy)) * scale
                yC = -float(cadr(xy)) * scale
                r = float(or(seg->radius 0.0)) * scale
                if(seg->isCircle && !isEtch then
                    unless(firstFlag fprintf(port ","))
                    fprintf(port "{\"type\":\"circle\",\"start\":[%s,%s],\"radius\":%s,\"width\":%s}"
                        boomflow_ibom_fmt(xC) boomflow_ibom_fmt(yC)
                        boomflow_ibom_fmt(r) boomflow_ibom_fmt(w))
                    wrote = t
                else
                    when(seg->startEnd
                        se = seg->startEnd
                        x1 = float(caar(se)) * scale
                        y1 = -float(cadar(se)) * scale
                        x2 = float(caadr(se)) * scale
                        y2 = -float(cadadr(se)) * scale
                        cw = seg->isClockwise
                        a1 = axlRadToDeg(atan2(y1 - yC x1 - xC))
                        when(a1 < 0.0 a1 = a1 + 360.0)
                        a2 = axlRadToDeg(atan2(y2 - yC x2 - xC))
                        when(a2 < 0.0 a2 = a2 + 360.0)
                        if(cw then
                            sA = a1
                            eA = a2
                        else
                            sA = a2
                            eA = a1
                        )
                        when(seg->isCircle || abs(sA - eA) < 0.001
                            eA = sA + 360.0
                        )
                        unless(firstFlag fprintf(port ","))
                        if(isEtch then
                            netName = or(when(seg->net seg->net->name) "")
                            fprintf(port "{\"net\":")
                            boomflow_ibom_wStr(port netName)
                            fprintf(port ",\"center\":[%s,%s],\"radius\":%s,\"startangle\":%s,\"endangle\":%s,\"width\":%s}"
                                boomflow_ibom_fmt(xC) boomflow_ibom_fmt(yC)
                                boomflow_ibom_fmt(r) boomflow_ibom_fmt(sA) boomflow_ibom_fmt(eA)
                                boomflow_ibom_fmt(w))
                        else
                            fprintf(port "{\"type\":\"arc\",\"start\":[%s,%s],\"radius\":%s,\"startangle\":%s,\"endangle\":%s,\"width\":%s}"
                                boomflow_ibom_fmt(xC) boomflow_ibom_fmt(yC)
                                boomflow_ibom_fmt(r) boomflow_ibom_fmt(sA) boomflow_ibom_fmt(eA)
                                boomflow_ibom_fmt(w))
                        )
                        wrote = t
                    )
                )
            )
        )
        wrote
    )
)

procedure( boomflow_ibom_writeText(port txtObj textKind textsAsSvgPaths scale firstFlag)
    let((tb thickness height width xy x y angle mir align justify pathLists svgParts segs idx ep pt cmd wrote)
        wrote = nil
        when(txtObj && txtObj->xy && stringp(txtObj->text) && strlen(txtObj->text) > 0
            tb = when(txtObj->textBlock car(errset(axlGetParam(sprintf(nil "paramTextBlock:%s" boomflow_ibom_propValToString(txtObj->textBlock))) nil)))
            height = float(if(tb && numberp(tb->height) && tb->height > 0.0 then tb->height else 1.0 / scale)) * scale
            width = float(if(tb && numberp(tb->width) && tb->width > 0.0 then tb->width else (height / scale) * 0.65)) * scale
            thickness = float(if(tb && numberp(tb->photoWidth) && tb->photoWidth > 0.0 then tb->photoWidth else (height / scale) * 0.12)) * scale
            when(thickness < 0.05 thickness = 0.08)

            ; Try true Allegro vector stroke path when enabled
            when(textsAsSvgPaths && strlen(txtObj->text) <= 80
                pathLists = car(errset(axlText2Lines(txtObj) nil))
                when(pathLists
                    svgParts = tconc(nil nil)
                    foreach(pathList pathLists
                        foreach(rp if(listp(pathList) pathList list(pathList))
                            segs = car(errset(axlPathGetPathSegs(rp) nil))
                            when(segs
                                idx = 0
                                foreach(seg segs
                                    ep = or(car(errset(axlPathSegGetEndPoint(seg) nil)) seg->_endPoint)
                                    when(ep
                                        cmd = if(idx == 0 "M" "L")
                                        idx = idx + 1
                                        tconc(svgParts sprintf(nil "%s %s %s"
                                            cmd
                                            boomflow_ibom_fmt(float(xCoord(ep)) * scale)
                                            boomflow_ibom_fmt(-float(yCoord(ep)) * scale)))
                                    )
                                )
                            )
                        )
                    )
                    when(cdr(car(svgParts))
                        unless(firstFlag fprintf(port ","))
                        fprintf(port "{\"svgpath\":")
                        boomflow_ibom_wStr(port buildString(cdr(car(svgParts)) " "))
                        fprintf(port ",\"thickness\":%s" boomflow_ibom_fmt(thickness))
                        when(textKind == "refdes" fprintf(port ",\"ref\":1"))
                        when(textKind == "value" fprintf(port ",\"val\":1"))
                        fprintf(port "}")
                        wrote = t
                    )
                )
            )

            ; Fallback to structured text object if SVG paths disabled or axlText2Lines returned nil
            unless(wrote
                xy = txtObj->xy
                x = float(xCoord(xy)) * scale
                y = -float(yCoord(xy)) * scale
                angle = float(or(txtObj->rotation 0.0))
                mir = if(txtObj->isMirrored "\"mirrored\"" "")
                align = upperCase(or(txtObj->justify "LEFT"))
                justify = cond(
                    (align == "LEFT" "[-1,1]")
                    (align == "RIGHT" "[1,1]")
                    (t "[0,1]")
                )
                unless(firstFlag fprintf(port ","))
                fprintf(port "{\"pos\":[%s,%s],\"text\":" boomflow_ibom_fmt(x) boomflow_ibom_fmt(y))
                boomflow_ibom_wStr(port txtObj->text)
                fprintf(port ",\"height\":%s,\"width\":%s,\"justify\":%s,\"thickness\":%s,\"attr\":[%s],\"angle\":%s"
                    boomflow_ibom_fmt(height) boomflow_ibom_fmt(width)
                    justify boomflow_ibom_fmt(thickness) mir boomflow_ibom_fmt(angle))
                when(textKind == "refdes" fprintf(port ",\"ref\":1"))
                when(textKind == "value" fprintf(port ",\"val\":1"))
                fprintf(port "}")
                wrote = t
            )
        )
        wrote
    )
)

procedure( boomflow_ibom_writeFilledShape(port shape scale firstFlag)
    let((parts mainPath voids vPath)
        mainPath = when(shape->segments boomflow_ibom_createSvgPath(shape->segments scale))
        if(!mainPath then
            nil
        else
            parts = tconc(nil mainPath)
            voids = shape->voids
            foreach(v voids
                vPath = when(v->segments boomflow_ibom_createSvgPath(v->segments scale))
                when(vPath tconc(parts vPath))
            )
            unless(firstFlag fprintf(port ","))
            fprintf(port "{\"svgpath\":")
            boomflow_ibom_wStr(port buildString(car(parts) " "))
            fprintf(port ",\"filled\":1,\"fillrule\":\"evenodd\"}")
            t
        )
    )
)

procedure( boomflow_ibom_bboxIntersects(objBox boardExtents marginDesignUnits)
    let((ox1 oy1 ox2 oy2 bx1 by1 bx2 by2)
        if(!boardExtents || !objBox then
            t
        else
            ox1 = min(float(caar(objBox)) float(caadr(objBox)))
            ox2 = max(float(caar(objBox)) float(caadr(objBox)))
            oy1 = min(float(cadar(objBox)) float(cadadr(objBox)))
            oy2 = max(float(cadar(objBox)) float(cadadr(objBox)))
            bx1 = min(float(caar(boardExtents)) float(caadr(boardExtents))) - marginDesignUnits
            bx2 = max(float(caar(boardExtents)) float(caadr(boardExtents))) + marginDesignUnits
            by1 = min(float(cadar(boardExtents)) float(cadadr(boardExtents))) - marginDesignUnits
            by2 = max(float(cadar(boardExtents)) float(cadadr(boardExtents))) + marginDesignUnits
            !(ox2 < bx1 || ox1 > bx2 || oy2 < by1 || oy1 > by2)
        )
    )
)

procedure( boomflow_ibom_ptInBbox(pt boardExtents marginDesignUnits)
    let((px py bx1 by1 bx2 by2)
        if(!boardExtents || !pt then
            t
        else
            px = float(car(pt))
            py = float(cadr(pt))
            bx1 = min(float(caar(boardExtents)) float(caadr(boardExtents))) - marginDesignUnits
            bx2 = max(float(caar(boardExtents)) float(caadr(boardExtents))) + marginDesignUnits
            by1 = min(float(cadar(boardExtents)) float(cadadr(boardExtents))) - marginDesignUnits
            by2 = max(float(cadar(boardExtents)) float(cadadr(boardExtents))) + marginDesignUnits
            px >= bx1 && px <= bx2 && py >= by1 && py <= by2
        )
    )
)

procedure( boomflow_ibom_writeZone(port zone scale firstFlag)
    let((netName parts mainPath voids vPath)
        mainPath = when(zone->segments boomflow_ibom_createSvgPath(zone->segments scale))
        if(!mainPath then
            nil
        else
            parts = tconc(nil mainPath)
            voids = zone->voids
            foreach(v voids
                vPath = when(v->segments boomflow_ibom_createSvgPath(v->segments scale))
                when(vPath tconc(parts vPath))
            )
            netName = or(when(zone->net zone->net->name) "")
            unless(firstFlag fprintf(port ","))
            fprintf(port "{\"svgpath\":")
            boomflow_ibom_wStr(port buildString(car(parts) " "))
            fprintf(port ",\"fillrule\":\"evenodd\",\"net\":")
            boomflow_ibom_wStr(port netName)
            fprintf(port "}")
            t
        )
    )
)

procedure( boomflow_ibom_writeVia(port via layerName scale firstFlag)
    let((xy pad bb w x y netName ps drillDia smLayer smPad hasSm)
        pad = car(errset(axlDBGetPad(via layerName "REGULAR") nil))
        if(pad && pad->bBox && upperCase(or(pad->figureName "")) != "NULL" then
            bb = pad->bBox
            w = abs(float(caadr(bb)) - float(caar(bb))) * scale
            if(w > 0.001 then
                xy = via->xy
                x = float(xCoord(xy)) * scale
                y = -float(yCoord(xy)) * scale
                netName = or(when(via->net via->net->name) "")
                ps = or(via->definition car(errset(axlLoadPadstack(via->name) nil)))
                drillDia = if(ps && numberp(ps->drillDiameter) && ps->drillDiameter > 0.0 then float(ps->drillDiameter) * scale else 0.0)
                smLayer = cond(
                    (upperCase(layerName) == "ETCH/TOP" "VIA CLASS/SOLDERMASK_TOP")
                    (upperCase(layerName) == "ETCH/BOTTOM" "VIA CLASS/SOLDERMASK_BOTTOM")
                    (t nil)
                )
                smPad = when(smLayer car(errset(axlDBGetPad(via smLayer "REGULAR") nil)))
                hasSm = (smPad && smPad->bBox && upperCase(or(smPad->figureName "")) != "NULL")
                unless(firstFlag fprintf(port ","))
                fprintf(port "{\"net\":")
                boomflow_ibom_wStr(port netName)
                fprintf(port ",\"start\":[%s,%s],\"end\":[%s,%s],\"width\":%s"
                    boomflow_ibom_fmt(x) boomflow_ibom_fmt(y)
                    boomflow_ibom_fmt(x) boomflow_ibom_fmt(y)
                    boomflow_ibom_fmt(w))
                when(drillDia > 0.001
                    fprintf(port ",\"drillsize\":%s" boomflow_ibom_fmt(drillDia))
                )
                when(hasSm
                    fprintf(port ",\"sm\":1")
                )
                fprintf(port "}")
                t
            else
                nil
            )
        else
            nil
        )
    )
)

; =============================================================================
; Board Geometry (Outline + Cutouts + Correct Y-down Bounding Box)
; =============================================================================

procedure( boomflow_ibom_collectBoardOutline(dsn)
    let((outlineShapes segs vis oldFilter objs)
        outlineShapes = nil
        when(car(errset(dsn->designOutline nil))
            outlineShapes = list(dsn->designOutline)
        )
        when(!outlineShapes && car(errset(axlIsLayer("BOARD GEOMETRY/DESIGN_OUTLINE") nil))
            outlineShapes = car(errset(axlDBGetShapes("BOARD GEOMETRY/DESIGN_OUTLINE") nil))
        )
        when(!outlineShapes && car(errset(axlIsLayer("BOARD GEOMETRY/OUTLINE") nil))
            outlineShapes = car(errset(axlDBGetShapes("BOARD GEOMETRY/OUTLINE") nil))
        )
        segs = tconc(nil nil)
        foreach(sh outlineShapes
            foreach(s or(sh->segments nil)
                tconc(segs s)
            )
        )
        ; SPB 16.6 fallback: outline may be lines/arcs instead of a shape
        unless(cdr(car(segs))
            vis = car(errset(axlVisibleGet() nil))
            errset(progn(
                axlVisibleDesign(nil)
                when(car(errset(axlIsLayer("BOARD GEOMETRY/DESIGN_OUTLINE") nil))
                    axlVisibleLayer("BOARD GEOMETRY/DESIGN_OUTLINE" t)
                )
                when(car(errset(axlIsLayer("BOARD GEOMETRY/OUTLINE") nil))
                    axlVisibleLayer("BOARD GEOMETRY/OUTLINE" t)
                )
                axlClearSelSet()
                axlSetFindFilter(?enabled '("noall" "lines" "shapes") ?onButtons '("all"))
                objs = axlGetSelSet(axlAddSelectAll())
                axlClearSelSet()
                foreach(o objs
                    foreach(s or(o->segments nil)
                        tconc(segs s)
                    )
                )
            ) nil)
            when(vis errset(axlVisibleSet(vis) nil))
        )
        cdr(car(segs))
    )
)

procedure( boomflow_ibom_writeBoardGeometry(port dsn pcbLinewidth scale)
    let((outlineSegs cutouts segList extents xMin yMin xMax yMax firstEdge wrote)
        outlineSegs = boomflow_ibom_collectBoardOutline(dsn)
        cutouts = when(car(errset(axlIsLayer("BOARD GEOMETRY/CUTOUT") nil))
            car(errset(axlDBGetShapes("BOARD GEOMETRY/CUTOUT") nil))
        )

        ; Compute bounding box from outline segments, or fallback to design extents
        extents = when(outlineSegs car(errset(axlDBGetExtents(outlineSegs nil) nil)))
        unless(extents
            extents = car(errset(dsn->bBox nil))
        )
        if(extents then
            xMin = float(caar(extents)) * scale
            xMax = float(caadr(extents)) * scale
            ; Y-down: Allegro yMax maps to miny (-yMax), Allegro yMin maps to maxy (-yMin)
            yMin = -float(cadadr(extents)) * scale
            yMax = -float(cadar(extents)) * scale
        else
            xMin = 0.0
            yMin = 0.0
            xMax = 100.0
            yMax = 100.0
        )

        fprintf(port "\"edges_bbox\":{\"minx\":%s,\"miny\":%s,\"maxx\":%s,\"maxy\":%s},\"edges\":["
            boomflow_ibom_fmt(xMin) boomflow_ibom_fmt(yMin)
            boomflow_ibom_fmt(xMax) boomflow_ibom_fmt(yMax))

        firstEdge = t
        foreach(seg outlineSegs
            wrote = boomflow_ibom_writeSeg(port seg pcbLinewidth scale nil firstEdge)
            when(wrote firstEdge = nil)
        )
        foreach(cut or(cutouts nil)
            foreach(seg or(cut->segments nil)
                wrote = boomflow_ibom_writeSeg(port seg pcbLinewidth scale nil firstEdge)
                when(wrote firstEdge = nil)
            )
        )
        fprintf(port "]")
        extents
    )
)

; =============================================================================
; Footprint BBox & Pads
; =============================================================================

procedure( boomflow_ibom_getLocalBbox(segments xOffMm yOffMm rotation scale)
    let((pts r xy x y xMin xMax yMin yMax hasPt)
        hasPt = nil
        xMin = 0.0
        xMax = 0.0
        yMin = 0.0
        yMax = 0.0
        foreach(seg segments
            pts = if(seg->radius then seg->bBox else seg->startEnd)
            foreach(pt or(pts nil)
                x = float(car(pt)) * scale - xOffMm
                y = -float(cadr(pt)) * scale - yOffMm
                xy = boomflow_ibom_rotateVec(list(x y) rotation)
                if(!hasPt then
                    xMin = car(xy)
                    xMax = car(xy)
                    yMin = cadr(xy)
                    yMax = cadr(xy)
                    hasPt = t
                else
                    when(car(xy) < xMin xMin = car(xy))
                    when(car(xy) > xMax xMax = car(xy))
                    when(cadr(xy) < yMin yMin = cadr(xy))
                    when(cadr(xy) > yMax yMax = cadr(xy))
                )
            )
        )
        if(hasPt then
            list(xMin yMin xMax yMax)
        else
            nil
        )
    )
)

procedure( boomflow_ibom_writeSinglePad(port pin pad layerTag padstack scale isPinOne firstFlag)
    let((xy xPos yPos netName angle bb xSize ySize figName shape svgPath
         isThrough holeType drillShape drillW drillH drillOx drillOy hasDrill
         inDia outDia startOut startIn)
        xy = pin->xy
        xPos = float(car(xy)) * scale
        yPos = -float(cadr(xy)) * scale
        netName = or(when(pin->net pin->net->name) "")
        angle = float(or(pin->rotation 0.0))

        isThrough = pin->isThrough
        hasDrill = nil
        drillShape = "circle"
        drillW = 0.0
        drillH = 0.0
        drillOx = 0.0
        drillOy = 0.0

        when(padstack
            holeType = upperCase(sprintf(nil "%s" or(padstack->holeType "")))
            when(holeType != "NONE"
                if(upperCase(or(padstack->usage "")) == "SLOT" || holeType == "OVAL_SLOT" || holeType == "RECTANGLE_SLOT" then
                    drillW = float(or(padstack->drillSizeWidth padstack->drillDiameter 0.0)) * scale
                    drillH = float(or(padstack->drillSizeHeight padstack->drillDiameter 0.0)) * scale
                    when(drillW > 0.001 || drillH > 0.001
                        hasDrill = t
                        drillShape = "oblong"
                    )
                else
                    drillW = float(or(padstack->drillDiameter padstack->drillSizeWidth 0.0)) * scale
                    when(drillW > 0.001
                        hasDrill = t
                        drillShape = "circle"
                        drillH = drillW
                    )
                )
                when(hasDrill && listp(padstack->drillOffset)
                    drillOx = float(or(car(padstack->drillOffset) 0.0)) * scale
                    drillOy = -float(or(cadr(padstack->drillOffset) 0.0)) * scale
                )
            )
        )

        svgPath = nil
        if(pad && pad->bBox then
            bb = pad->bBox
            xSize = abs(float(caadr(bb)) - float(caar(bb))) * scale
            ySize = abs(float(cadadr(bb)) - float(cadar(bb))) * scale
            figName = upperCase(or(pad->figureName "RECTANGLE"))
            cond(
                (figName == "CIRCLE"
                    shape = "circle"
                )
                (figName == "NULL"
                    shape = "circle"
                    xSize = 0.0
                    ySize = 0.0
                )
                (figName == "DONUT"
                    shape = "custom"
                    inDia = float(or(pad->inside 0.0)) * scale
                    outDia = xSize
                    startOut = list(outDia / 2.0 0.0)
                    startIn = list(inDia / 2.0 0.0)
                    svgPath = strcat(
                        boomflow_ibom_arcToSvgPath(t list(0.0 0.0) list(startOut startOut) t outDia / 2.0 t)
                        " "
                        boomflow_ibom_arcToSvgPath(t list(0.0 0.0) list(startIn startIn) nil inDia / 2.0 t)
                    )
                )
                (pad->figure
                    svgPath = boomflow_ibom_figureToSvgPath(pad->figure xPos yPos angle scale)
                    if(svgPath then
                        shape = "custom"
                    else
                        shape = "rect"
                    )
                )
                (t
                    shape = "rect"
                )
            )
        else
            ; Mechanical hole with no regular copper
            shape = "circle"
            xSize = 0.0
            ySize = 0.0
        )

        unless(firstFlag fprintf(port ","))
        fprintf(port "{\"layers\":%s,\"pos\":[%s,%s],\"size\":[%s,%s],\"angle\":%s,\"shape\":\"%s\",\"net\":"
            layerTag
            boomflow_ibom_fmt(xPos) boomflow_ibom_fmt(yPos)
            boomflow_ibom_fmt(xSize) boomflow_ibom_fmt(ySize)
            boomflow_ibom_fmt(angle) shape)
        boomflow_ibom_wStr(port netName)
        fprintf(port ",\"type\":\"%s\"" if(isThrough || hasDrill "th" "smd"))
        when(svgPath
            fprintf(port ",\"svgpath\":")
            boomflow_ibom_wStr(port svgPath)
        )
        when(isPinOne
            fprintf(port ",\"pin1\":1")
        )
        when(pin->number && stringp(pin->number) && strlen(pin->number) > 0
            fprintf(port ",\"pin\":")
            boomflow_ibom_wStr(port pin->number)
        )
        when(hasDrill
            fprintf(port ",\"drillshape\":\"%s\",\"drillsize\":[%s,%s],\"offset\":[%s,%s]"
                drillShape
                boomflow_ibom_fmt(drillW) boomflow_ibom_fmt(drillH)
                boomflow_ibom_fmt(drillOx) boomflow_ibom_fmt(drillOy))
        )
        fprintf(port "}")
        t
    )
)

procedure( boomflow_ibom_writeFootprint(port symbol scale firstFlag)
    let((refdes layer xy xMm yMm angle boxTop boxBot mergedBox xSize ySize xCtr yCtr
         rotCtr bBoxVec xPos yPos outAngle ext pins firstPad padstack topPad botPad
         hasTop hasBot isPinOne pinNum)
        refdes = symbol->refdes
        layer = if(upperCase(or(symbol->layer "TOP")) == "TOP" "F" "B")
        xy = symbol->xy
        xMm = float(car(xy)) * scale
        yMm = -float(cadr(xy)) * scale
        angle = float(or(symbol->rotation 0.0))

        boxTop = nil
        boxBot = nil
        foreach(ch or(symbol->children nil)
            when(ch->objType == "shape" && ch->segments
                cond(
                    (ch->layer == "PACKAGE GEOMETRY/PLACE_BOUND_TOP"
                        boxTop = boomflow_ibom_getLocalBbox(ch->segments xMm yMm angle scale)
                    )
                    (ch->layer == "PACKAGE GEOMETRY/PLACE_BOUND_BOTTOM"
                        boxBot = boomflow_ibom_getLocalBbox(ch->segments xMm yMm angle scale)
                    )
                )
            )
        )

        mergedBox = cond(
            (boxTop && boxBot
                list(
                    min(nth(0 boxTop) nth(0 boxBot))
                    min(nth(1 boxTop) nth(1 boxBot))
                    max(nth(2 boxTop) nth(2 boxBot))
                    max(nth(3 boxTop) nth(3 boxBot))
                )
            )
            (boxTop boxTop)
            (boxBot boxBot)
            (t nil)
        )

        if(mergedBox then
            xSize = nth(2 mergedBox) - nth(0 mergedBox)
            ySize = nth(3 mergedBox) - nth(1 mergedBox)
            xCtr = (nth(0 mergedBox) + nth(2 mergedBox)) / 2.0
            yCtr = (nth(1 mergedBox) + nth(3 mergedBox)) / 2.0
            rotCtr = boomflow_ibom_rotateVec(list(xCtr yCtr) -angle)
            bBoxVec = boomflow_ibom_rotateVec(list(-xSize / 2.0 -ySize / 2.0) -angle)
            xPos = xMm + car(bBoxVec) + car(rotCtr)
            yPos = yMm + cadr(bBoxVec) + cadr(rotCtr)
            outAngle = angle
        else
            ; Fallback to axis-aligned symbol extents (angle = 0 so box accurately encloses symbol)
            ext = car(errset(axlDBGetExtents(symbol nil) nil))
            if(ext then
                xPos = float(caar(ext)) * scale
                yPos = -float(cadadr(ext)) * scale
                xSize = abs(float(caadr(ext)) - float(caar(ext))) * scale
                ySize = abs(float(cadadr(ext)) - float(cadar(ext))) * scale
                outAngle = 0.0
            else
                xPos = xMm - 0.5
                yPos = yMm - 0.5
                xSize = 1.0
                ySize = 1.0
                outAngle = 0.0
            )
        )

        unless(firstFlag fprintf(port ","))
        fprintf(port "{\"ref\":")
        boomflow_ibom_wStr(port refdes)
        fprintf(port ",\"center\":[%s,%s],\"bbox\":{\"pos\":[%s,%s],\"angle\":%s,\"relpos\":[0,0],\"size\":[%s,%s]},\"pads\":["
            boomflow_ibom_fmt(xMm) boomflow_ibom_fmt(yMm)
            boomflow_ibom_fmt(xPos) boomflow_ibom_fmt(yPos)
            boomflow_ibom_fmt(outAngle)
            boomflow_ibom_fmt(xSize) boomflow_ibom_fmt(ySize))

        firstPad = t
        foreach(pin or(symbol->pins nil)
            when(pin->xy
                pinNum = upperCase(or(pin->number ""))
                isPinOne = (pinNum == "1" || pinNum == "A" || pinNum == "A1")
                padstack = or(pin->definition car(errset(axlLoadPadstack(pin->name) nil)))
                topPad = car(errset(axlDBGetPad(pin "ETCH/TOP" "REGULAR") nil))
                botPad = car(errset(axlDBGetPad(pin "ETCH/BOTTOM" "REGULAR") nil))
                hasTop = (topPad && topPad->bBox && upperCase(or(topPad->figureName "")) != "NULL")
                hasBot = (botPad && botPad->bBox && upperCase(or(botPad->figureName "")) != "NULL")
                cond(
                    (hasTop && hasBot
                        boomflow_ibom_writeSinglePad(port pin topPad "[\"F\"]" padstack scale isPinOne firstPad)
                        firstPad = nil
                        boomflow_ibom_writeSinglePad(port pin botPad "[\"B\"]" padstack scale isPinOne firstPad)
                    )
                    (hasTop
                        boomflow_ibom_writeSinglePad(port pin topPad "[\"F\"]" padstack scale isPinOne firstPad)
                        firstPad = nil
                    )
                    (hasBot
                        boomflow_ibom_writeSinglePad(port pin botPad "[\"B\"]" padstack scale isPinOne firstPad)
                        firstPad = nil
                    )
                    (t
                        ; Mechanical drill/slot without copper
                        boomflow_ibom_writeSinglePad(port pin nil "[\"F\",\"B\"]" padstack scale isPinOne firstPad)
                        firstPad = nil
                    )
                )
            )
        )

        fprintf(port "],\"drawings\":[],\"layer\":\"%s\"}" layer)
        t
    )
)

; =============================================================================
; Drawings (Silkscreen & Fabrication/Assembly) + Footprints
; =============================================================================

procedure( boomflow_ibom_collectBoardDrawings(boardExtents marginDu)
    let((vis objs boardSilkF boardSilkB boardFabF boardFabB boardSmF boardSmB ly)
        boardSilkF = tconc(nil nil)
        boardSilkB = tconc(nil nil)
        boardFabF = tconc(nil nil)
        boardFabB = tconc(nil nil)
        boardSmF = tconc(nil nil)
        boardSmB = tconc(nil nil)

        vis = car(errset(axlVisibleGet() nil))
        errset(progn(
            axlVisibleDesign(nil)
            axlVisibleLayer("BOARD GEOMETRY/SILKSCREEN_TOP" t)
            axlVisibleLayer("BOARD GEOMETRY/SILKSCREEN_BOTTOM" t)
            axlVisibleLayer("BOARD GEOMETRY/ASSEMBLY_TOP" t)
            axlVisibleLayer("BOARD GEOMETRY/ASSEMBLY_BOTTOM" t)
            axlVisibleLayer("BOARD GEOMETRY/SOLDERMASK_TOP" t)
            axlVisibleLayer("BOARD GEOMETRY/SOLDERMASK_BOTTOM" t)
            axlVisibleLayer("PACKAGE GEOMETRY/SILKSCREEN_TOP" t)
            axlVisibleLayer("PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" t)
            axlVisibleLayer("PACKAGE GEOMETRY/ASSEMBLY_TOP" t)
            axlVisibleLayer("PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" t)
            axlVisibleLayer("PACKAGE GEOMETRY/SOLDERMASK_TOP" t)
            axlVisibleLayer("PACKAGE GEOMETRY/SOLDERMASK_BOTTOM" t)
            axlVisibleLayer("MANUFACTURING/AUTOSILK_TOP" t)
            axlVisibleLayer("MANUFACTURING/AUTOSILK_BOTTOM" t)
            axlClearSelSet()
            axlSetFindFilter(?enabled '("noall" "lines" "shapes" "text") ?onButtons '("all"))
            objs = axlGetSelSet(axlAddSelectAll())
            axlClearSelSet()
            foreach(o objs
                ; Collect board-level objects (not owned by any symbol); symbol children are collected below
                unless(o->parent && o->parent->objType == "symbol"
                    when(boomflow_ibom_bboxIntersects(o->bBox boardExtents marginDu)
                        ly = upperCase(or(o->layer ""))
                        cond(
                            (ly == "BOARD GEOMETRY/SILKSCREEN_TOP" || ly == "PACKAGE GEOMETRY/SILKSCREEN_TOP" || ly == "MANUFACTURING/AUTOSILK_TOP"
                                tconc(boardSilkF o))
                            (ly == "BOARD GEOMETRY/SILKSCREEN_BOTTOM" || ly == "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" || ly == "MANUFACTURING/AUTOSILK_BOTTOM"
                                tconc(boardSilkB o))
                            (ly == "BOARD GEOMETRY/ASSEMBLY_TOP" || ly == "PACKAGE GEOMETRY/ASSEMBLY_TOP"
                                tconc(boardFabF o))
                            (ly == "BOARD GEOMETRY/ASSEMBLY_BOTTOM" || ly == "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM"
                                tconc(boardFabB o))
                            (ly == "BOARD GEOMETRY/SOLDERMASK_TOP" || ly == "PACKAGE GEOMETRY/SOLDERMASK_TOP"
                                tconc(boardSmF o))
                            (ly == "BOARD GEOMETRY/SOLDERMASK_BOTTOM" || ly == "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM"
                                tconc(boardSmB o))
                        )
                    )
                )
            )
        ) nil)
        when(vis errset(axlVisibleSet(vis) nil))

        list(
            cdr(car(boardSilkF))
            cdr(car(boardSilkB))
            cdr(car(boardFabF))
            cdr(car(boardFabB))
            cdr(car(boardSmF))
            cdr(car(boardSmB))
        )
    )
)

procedure( boomflow_ibom_writeDrawingList(port entries overrideWidth textsAsSvgPaths scale @optional (forceFillShapes nil))
    let((firstItem obj kind wrote seen)
        seen = makeTable("ibomSeenDrw" nil)
        fprintf(port "[")
        firstItem = t
        foreach(entry entries
            obj = car(entry)
            kind = cadr(entry)
            when(obj && !seen[obj]
                seen[obj] = t
                cond(
                    ((obj->objType == "shape" || obj->objType == "polygon") && obj->segments && (obj->fill || obj->voids || forceFillShapes)
                        wrote = boomflow_ibom_writeFilledShape(port obj scale firstItem)
                        when(wrote firstItem = nil)
                    )
                    ((obj->objType == "path" || obj->objType == "shape" || obj->objType == "polygon") && obj->segments
                        foreach(seg obj->segments
                            wrote = boomflow_ibom_writeSeg(port seg overrideWidth scale nil firstItem)
                            when(wrote firstItem = nil)
                        )
                    )
                    (obj->objType == "text"
                        wrote = boomflow_ibom_writeText(port obj kind textsAsSvgPaths scale firstItem)
                        when(wrote firstItem = nil)
                    )
                )
            )
        )
        fprintf(port "]")
    )
)

procedure( boomflow_ibom_writeDrawingsAndFootprints(port dsn boardExtents variantSet excludeDNP textsAsSvgPaths fabLinewidth silkLinewidth scale)
    let((silkF silkB fabF fabB smF smB boardDrawings symbols excludeSym ly firstFp marginDu symInBoard)
        silkF = tconc(nil nil)
        silkB = tconc(nil nil)
        fabF = tconc(nil nil)
        fabB = tconc(nil nil)
        smF = tconc(nil nil)
        smB = tconc(nil nil)
        marginDu = 2.0 / scale

        ; 1. Board-level silkscreen, assembly & soldermask openings (including AutoSilk)
        boardDrawings = boomflow_ibom_collectBoardDrawings(boardExtents marginDu)
        foreach(o nth(0 boardDrawings) tconc(silkF list(o nil)))
        foreach(o nth(1 boardDrawings) tconc(silkB list(o nil)))
        foreach(o nth(2 boardDrawings) tconc(fabF list(o nil)))
        foreach(o nth(3 boardDrawings) tconc(fabB list(o nil)))
        foreach(o nth(4 boardDrawings) tconc(smF list(o nil)))
        foreach(o nth(5 boardDrawings) tconc(smB list(o nil)))

        ; 2. Symbol children drawings — includes BOTH refdes components AND in-board mechanical/logo symbols (e.g. GTLOGO)
        symbols = or(dsn->symbols nil)
        foreach(sym symbols
            if(sym->refdes then
                excludeSym = (variantSet && excludeDNP && !variantSet[sym->refdes])
                unless(excludeSym
                    foreach(ch or(sym->children nil)
                        ly = upperCase(or(ch->layer ""))
                        cond(
                            (ly == "PACKAGE GEOMETRY/SILKSCREEN_TOP" || ly == "BOARD GEOMETRY/SILKSCREEN_TOP"
                                tconc(silkF list(ch nil)))
                            (ly == "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM" || ly == "BOARD GEOMETRY/SILKSCREEN_BOTTOM"
                                tconc(silkB list(ch nil)))
                            (ly == "REF DES/SILKSCREEN_TOP" when(ch->objType == "text" tconc(silkF list(ch "refdes"))))
                            (ly == "REF DES/SILKSCREEN_BOTTOM" when(ch->objType == "text" tconc(silkB list(ch "refdes"))))
                            (ly == "COMPONENT VALUE/SILKSCREEN_TOP" when(ch->objType == "text" tconc(silkF list(ch "value"))))
                            (ly == "COMPONENT VALUE/SILKSCREEN_BOTTOM" when(ch->objType == "text" tconc(silkB list(ch "value"))))
                            (ly == "PACKAGE GEOMETRY/ASSEMBLY_TOP" || ly == "BOARD GEOMETRY/ASSEMBLY_TOP"
                                tconc(fabF list(ch nil)))
                            (ly == "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM" || ly == "BOARD GEOMETRY/ASSEMBLY_BOTTOM"
                                tconc(fabB list(ch nil)))
                            (ly == "REF DES/ASSEMBLY_TOP" when(ch->objType == "text" tconc(fabF list(ch "refdes"))))
                            (ly == "REF DES/ASSEMBLY_BOTTOM" when(ch->objType == "text" tconc(fabB list(ch "refdes"))))
                            (ly == "COMPONENT VALUE/ASSEMBLY_TOP" when(ch->objType == "text" tconc(fabF list(ch "value"))))
                            (ly == "COMPONENT VALUE/ASSEMBLY_BOTTOM" when(ch->objType == "text" tconc(fabB list(ch "value"))))
                            (ly == "PACKAGE GEOMETRY/SOLDERMASK_TOP" || ly == "BOARD GEOMETRY/SOLDERMASK_TOP"
                                tconc(smF list(ch nil)))
                            (ly == "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM" || ly == "BOARD GEOMETRY/SOLDERMASK_BOTTOM"
                                tconc(smB list(ch nil)))
                        )
                    )
                )
            else
                ; Mechanical / logo / fiducial / format symbols without refdes (skip far-off panel rail symbols)
                symInBoard = boomflow_ibom_bboxIntersects(sym->bBox boardExtents marginDu)
                when(symInBoard
                    foreach(ch or(sym->children nil)
                        ly = upperCase(or(ch->layer ""))
                        cond(
                            (ly == "BOARD GEOMETRY/SILKSCREEN_TOP" || ly == "PACKAGE GEOMETRY/SILKSCREEN_TOP"
                                tconc(silkF list(ch nil)))
                            (ly == "BOARD GEOMETRY/SILKSCREEN_BOTTOM" || ly == "PACKAGE GEOMETRY/SILKSCREEN_BOTTOM"
                                tconc(silkB list(ch nil)))
                            (ly == "BOARD GEOMETRY/ASSEMBLY_TOP" || ly == "PACKAGE GEOMETRY/ASSEMBLY_TOP"
                                tconc(fabF list(ch nil)))
                            (ly == "BOARD GEOMETRY/ASSEMBLY_BOTTOM" || ly == "PACKAGE GEOMETRY/ASSEMBLY_BOTTOM"
                                tconc(fabB list(ch nil)))
                            (ly == "BOARD GEOMETRY/SOLDERMASK_TOP" || ly == "PACKAGE GEOMETRY/SOLDERMASK_TOP"
                                tconc(smF list(ch nil)))
                            (ly == "BOARD GEOMETRY/SOLDERMASK_BOTTOM" || ly == "PACKAGE GEOMETRY/SOLDERMASK_BOTTOM"
                                tconc(smB list(ch nil)))
                        )
                    )
                )
            )
        )

        ; Write drawings object (silkscreen, fabrication, and soldermask openings)
        fprintf(port "\"drawings\":{\"silkscreen\":{\"F\":")
        boomflow_ibom_writeDrawingList(port cdr(car(silkF)) silkLinewidth textsAsSvgPaths scale nil)
        fprintf(port ",\"B\":")
        boomflow_ibom_writeDrawingList(port cdr(car(silkB)) silkLinewidth textsAsSvgPaths scale nil)
        fprintf(port "},\"fabrication\":{\"F\":")
        boomflow_ibom_writeDrawingList(port cdr(car(fabF)) fabLinewidth textsAsSvgPaths scale nil)
        fprintf(port ",\"B\":")
        boomflow_ibom_writeDrawingList(port cdr(car(fabB)) fabLinewidth textsAsSvgPaths scale nil)
        fprintf(port "},\"soldermask\":{\"F\":")
        boomflow_ibom_writeDrawingList(port cdr(car(smF)) silkLinewidth textsAsSvgPaths scale t)
        fprintf(port ",\"B\":")
        boomflow_ibom_writeDrawingList(port cdr(car(smB)) silkLinewidth textsAsSvgPaths scale t)
        fprintf(port "}},\"footprints\":[")

        ; Write footprints array
        firstFp = t
        foreach(sym symbols
            when(sym->refdes
                boomflow_ibom_writeFootprint(port sym scale firstFp)
                firstFp = nil
            )
        )
        fprintf(port "]")
    )
)

; =============================================================================
; Copper (Tracks, Vias, Zones) & Nets
; =============================================================================

procedure( boomflow_ibom_collectStackup()
    let((xs out seen row name kind etchParam)
        out = tconc(nil nil)
        seen = makeTable("ibomSeenStackup" nil)
        xs = car(errset(axlGetXSection() nil))
        foreach(row or(xs nil)
            when(listp(row)
                name = car(row)
                kind = upperCase(or(cadr(row) ""))
                when(stringp(name) && strlen(name) > 0 && (kind == "CONDUCTOR" || kind == "PLANE")
                    unless(seen[upperCase(name)]
                        seen[upperCase(name)] = t
                        tconc(out list(name kind))
                    )
                )
            )
        )
        unless(cdr(car(out))
            etchParam = car(errset(axlGetParam("paramLayerGroup:ETCH") nil))
            foreach(name or(when(etchParam etchParam->groupMembers) nil)
                when(stringp(name) && strlen(name) > 0 && !seen[upperCase(name)]
                    seen[upperCase(name)] = t
                    tconc(out list(name "CONDUCTOR"))
                )
            )
        )
        cdr(car(out))
    )
)

procedure( boomflow_ibom_writeCopper(port dsn boardExtents includeCopper includeInnerLayers scale)
    let((nets tracksF tracksB viasList zonesF zonesB seenShapes seenVias firstItem wrote ly marginDu vis extraVias
         stackup innerList innerTrackTbl innerZoneTbl pair lyName lyUpper etchKey firstLayer)
        if(!includeCopper then
            fprintf(port "\"tracks\":{\"F\":[],\"B\":[]},\"zones\":{\"F\":[],\"B\":[]}")
        else
            tracksF = tconc(nil nil)
            tracksB = tconc(nil nil)
            viasList = tconc(nil nil)
            zonesF = tconc(nil nil)
            zonesB = tconc(nil nil)
            seenShapes = makeTable("ibomSeenShapes" nil)
            seenVias = makeTable("ibomSeenVias" nil)
            marginDu = 0.5 / scale

            stackup = nil
            innerList = tconc(nil nil)
            innerTrackTbl = makeTable("ibomInnerTrk" nil)
            innerZoneTbl = makeTable("ibomInnerZn" nil)
            when(includeInnerLayers
                stackup = boomflow_ibom_collectStackup()
                foreach(pair stackup
                    lyName = car(pair)
                    lyUpper = upperCase(lyName)
                    when(lyUpper != "TOP" && lyUpper != "BOTTOM"
                        etchKey = strcat("ETCH/" lyUpper)
                        innerTrackTbl[etchKey] = tconc(nil nil)
                        innerZoneTbl[etchKey] = tconc(nil nil)
                        tconc(innerList pair)
                    )
                )
            )

            nets = or(dsn->nets nil)
            foreach(net nets
                foreach(br or(net->branches nil)
                    foreach(ch or(br->children nil)
                        cond(
                            (ch->objType == "path" && ch->segments
                                ly = upperCase(or(ch->layer ""))
                                cond(
                                    (ly == "ETCH/TOP"
                                        foreach(seg ch->segments tconc(tracksF seg))
                                    )
                                    (ly == "ETCH/BOTTOM"
                                        foreach(seg ch->segments tconc(tracksB seg))
                                    )
                                    (includeInnerLayers && innerTrackTbl[ly]
                                        foreach(seg ch->segments tconc(innerTrackTbl[ly] seg))
                                    )
                                )
                            )
                            (ch->objType == "via"
                                unless(seenVias[ch]
                                    seenVias[ch] = t
                                    tconc(viasList ch)
                                )
                            )
                            (ch->objType == "shape"
                                ly = upperCase(or(ch->layer ""))
                                unless(seenShapes[ch]
                                    seenShapes[ch] = t
                                    cond(
                                        (ly == "ETCH/TOP" tconc(zonesF ch))
                                        (ly == "ETCH/BOTTOM" tconc(zonesB ch))
                                        (includeInnerLayers && innerZoneTbl[ly] tconc(innerZoneTbl[ly] ch))
                                    )
                                )
                            )
                        )
                    )
                )
            )

            ; Catch un-netted / dummy-net copper shapes on TOP, BOTTOM, and inner layers
            foreach(sh or(car(errset(axlDBGetShapes("ETCH/TOP") nil)) nil)
                unless(seenShapes[sh]
                    when(boomflow_ibom_bboxIntersects(sh->bBox boardExtents marginDu)
                        seenShapes[sh] = t
                        tconc(zonesF sh)
                    )
                )
            )
            foreach(sh or(car(errset(axlDBGetShapes("ETCH/BOTTOM") nil)) nil)
                unless(seenShapes[sh]
                    when(boomflow_ibom_bboxIntersects(sh->bBox boardExtents marginDu)
                        seenShapes[sh] = t
                        tconc(zonesB sh)
                    )
                )
            )
            when(includeInnerLayers
                foreach(pair cdr(car(innerList))
                    lyName = car(pair)
                    etchKey = strcat("ETCH/" upperCase(lyName))
                    foreach(sh or(car(errset(axlDBGetShapes(strcat("ETCH/" lyName)) nil)) nil)
                        unless(seenShapes[sh]
                            when(boomflow_ibom_bboxIntersects(sh->bBox boardExtents marginDu)
                                seenShapes[sh] = t
                                tconc(innerZoneTbl[etchKey] sh)
                            )
                        )
                    )
                )
            )

            ; Catch un-netted in-board vias (e.g. un-netted stitching vias, excluding off-board panel mouse-bites)
            vis = car(errset(axlVisibleGet() nil))
            errset(progn(
                axlVisibleDesign(nil)
                axlVisibleLayer("VIA CLASS/TOP" t)
                axlVisibleLayer("VIA CLASS/BOTTOM" t)
                axlClearSelSet()
                axlSetFindFilter(?enabled '("noall" "vias") ?onButtons '("all"))
                extraVias = axlGetSelSet(axlAddSelectAll())
                axlClearSelSet()
                foreach(v extraVias
                    unless(seenVias[v]
                        when(boomflow_ibom_ptInBbox(v->xy boardExtents 0.0)
                            seenVias[v] = t
                            tconc(viasList v)
                        )
                    )
                )
            ) nil)
            when(vis errset(axlVisibleSet(vis) nil))

            ; Stream tracks F (tracks + top via pads)
            fprintf(port "\"tracks\":{\"F\":[")
            firstItem = t
            foreach(seg cdr(car(tracksF))
                wrote = boomflow_ibom_writeSeg(port seg nil scale t firstItem)
                when(wrote firstItem = nil)
            )
            foreach(v cdr(car(viasList))
                wrote = boomflow_ibom_writeVia(port v "ETCH/TOP" scale firstItem)
                when(wrote firstItem = nil)
            )
            fprintf(port "],\"B\":[")
            firstItem = t
            foreach(seg cdr(car(tracksB))
                wrote = boomflow_ibom_writeSeg(port seg nil scale t firstItem)
                when(wrote firstItem = nil)
            )
            foreach(v cdr(car(viasList))
                wrote = boomflow_ibom_writeVia(port v "ETCH/BOTTOM" scale firstItem)
                when(wrote firstItem = nil)
            )
            fprintf(port "]},\"zones\":{\"F\":[")
            firstItem = t
            foreach(z cdr(car(zonesF))
                wrote = boomflow_ibom_writeZone(port z scale firstItem)
                when(wrote firstItem = nil)
            )
            fprintf(port "],\"B\":[")
            firstItem = t
            foreach(z cdr(car(zonesB))
                wrote = boomflow_ibom_writeZone(port z scale firstItem)
                when(wrote firstItem = nil)
            )
            fprintf(port "]}")

            ; Optional full-stackup & inner conductor layers (for PCB Diff tool)
            when(includeInnerLayers
                fprintf(port ",\"stackup\":[")
                firstLayer = t
                foreach(pair or(stackup nil)
                    unless(firstLayer fprintf(port ","))
                    firstLayer = nil
                    fprintf(port "{\"name\":")
                    boomflow_ibom_wStr(port car(pair))
                    fprintf(port ",\"kind\":")
                    boomflow_ibom_wStr(port cadr(pair))
                    fprintf(port "}")
                )
                fprintf(port "],\"inner_layers\":[")
                firstLayer = t
                foreach(pair cdr(car(innerList))
                    lyName = car(pair)
                    etchKey = strcat("ETCH/" upperCase(lyName))
                    unless(firstLayer fprintf(port ","))
                    firstLayer = nil
                    fprintf(port "{\"name\":")
                    boomflow_ibom_wStr(port lyName)
                    fprintf(port ",\"kind\":")
                    boomflow_ibom_wStr(port cadr(pair))
                    fprintf(port ",\"tracks\":[")
                    firstItem = t
                    foreach(seg cdr(car(innerTrackTbl[etchKey]))
                        wrote = boomflow_ibom_writeSeg(port seg nil scale t firstItem)
                        when(wrote firstItem = nil)
                    )
                    foreach(v cdr(car(viasList))
                        wrote = boomflow_ibom_writeVia(port v strcat("ETCH/" lyName) scale firstItem)
                        when(wrote firstItem = nil)
                    )
                    fprintf(port "],\"zones\":[")
                    firstItem = t
                    foreach(z cdr(car(innerZoneTbl[etchKey]))
                        wrote = boomflow_ibom_writeZone(port z scale firstItem)
                        when(wrote firstItem = nil)
                    )
                    fprintf(port "]}")
                )
                fprintf(port "]")
            )
        )
    )
)

procedure( boomflow_ibom_writeNets(port dsn)
    let((firstNet netName)
        fprintf(port "\"nets\":[")
        firstNet = t
        foreach(net or(dsn->nets nil)
            netName = net->name
            when(stringp(netName) && strlen(netName) > 0
                unless(firstNet fprintf(port ","))
                firstNet = nil
                boomflow_ibom_wStr(port netName)
            )
        )
        fprintf(port "]")
    )
)

; =============================================================================
; Component Table (with Value, Footprint, Device, User Properties & Variants)
; =============================================================================

procedure( boomflow_ibom_propValToString(val)
    cond(
        (stringp(val) val)
        (fixp(val) sprintf(nil "%d" val))
        (floatp(val) boomflow_ibom_fmt(val))
        (val == nil "")
        (t sprintf(nil "%L" val))
    )
)

procedure( boomflow_ibom_writeComponents(port dsn variantSet alternateParts)
    let((firstComp symbols refdes layer comp compdef pkg value devType partNum
         defProps instProps seenKeys firstExtra kName vStr isDnp)
        fprintf(port "\"components\":[")
        firstComp = t
        symbols = or(dsn->symbols nil)
        foreach(sym symbols
            refdes = sym->refdes
            when(refdes
                layer = if(upperCase(or(sym->layer "TOP")) == "TOP" "F" "B")
                comp = sym->component
                compdef = when(comp comp->compdef)
                pkg = or(
                    when(comp comp->package)
                    sym->name
                    ""
                )
                defProps = when(compdef car(errset(axlDBGetProperties(compdef) nil)))
                instProps = when(comp car(errset(axlDBGetProperties(comp) nil)))

                value = nil
                when(alternateParts && alternateParts[refdes]
                    value = alternateParts[refdes]
                )
                unless(value
                    when(instProps
                        value = cadr(assoc('VALUE instProps))
                    )
                )
                unless(value
                    when(defProps
                        value = cadr(assoc('VALUE defProps))
                    )
                )
                unless(value
                    when(comp && comp->value
                        value = comp->value
                    )
                )
                value = boomflow_ibom_propValToString(value)
                when(value == ""
                    value = or(when(comp comp->deviceType) "")
                )

                isDnp = (variantSet && !variantSet[refdes])

                unless(firstComp fprintf(port ","))
                firstComp = nil
                fprintf(port "{\"attr\":\"%s\",\"footprint\":" if(isDnp "DNP" ""))
                boomflow_ibom_wStr(port pkg)
                fprintf(port ",\"layer\":\"%s\",\"ref\":" layer)
                boomflow_ibom_wStr(port refdes)
                fprintf(port ",\"val\":")
                boomflow_ibom_wStr(port value)
                fprintf(port ",\"extra_fields\":{")

                seenKeys = makeTable("ibomExtraKeys" nil)
                firstExtra = t

                when(isDnp
                    seenKeys["DNP"] = t
                    fprintf(port "\"DNP\":\"1\"")
                    firstExtra = nil
                )

                ; Include Device Type / Part Number when available
                devType = when(comp comp->deviceType)
                when(stringp(devType) && strlen(devType) > 0 && !seenKeys["DEVICE"]
                    seenKeys["DEVICE"] = t
                    unless(firstExtra fprintf(port ","))
                    firstExtra = nil
                    fprintf(port "\"DEVICE\":")
                    boomflow_ibom_wStr(port devType)
                )
                partNum = when(comp comp->partNumber)
                when(stringp(partNum) && strlen(partNum) > 0 && !seenKeys["PART_NUMBER"]
                    seenKeys["PART_NUMBER"] = t
                    unless(firstExtra fprintf(port ","))
                    firstExtra = nil
                    fprintf(port "\"PART_NUMBER\":")
                    boomflow_ibom_wStr(port partNum)
                )

                ; Component instance properties override compdef properties
                foreach(prop or(instProps nil)
                    kName = sprintf(nil "%L" car(prop))
                    unless(seenKeys[kName]
                        seenKeys[kName] = t
                        vStr = boomflow_ibom_propValToString(cadr(prop))
                        unless(firstExtra fprintf(port ","))
                        firstExtra = nil
                        boomflow_ibom_wStr(port kName)
                        fprintf(port ":")
                        boomflow_ibom_wStr(port vStr)
                    )
                )
                foreach(prop or(defProps nil)
                    kName = sprintf(nil "%L" car(prop))
                    unless(seenKeys[kName]
                        seenKeys[kName] = t
                        vStr = boomflow_ibom_propValToString(cadr(prop))
                        unless(firstExtra fprintf(port ","))
                        firstExtra = nil
                        boomflow_ibom_wStr(port kName)
                        fprintf(port ":")
                        boomflow_ibom_wStr(port vStr)
                    )
                )

                fprintf(port "}}")
            )
        )
        fprintf(port "]")
    )
)

; =============================================================================
; Main Export Entry Points (Bridged Live Board & Headless Batch)
; =============================================================================

procedure( boomflow_ibom_export(outJsonPath receiptPath @optional (includeCopper t) (textsAsSvgPaths t) (excludeDNP nil) (rev "") (company "") (titleOverride "") (includeInnerLayers nil))
    let((dsn port rpt scale dsnName title unitName dateStr ok errMsg)
        ok = nil
        errMsg = ""
        ; Flush Allegro's SKILL dbid attribute cache before traversing geometry.
        ; After axlDBChangeDesignOrigin (or other in-place DB edits), cached dbid
        ; attributes (seg->startEnd, pin->xy, symbol->xy, shape->segments, bBox)
        ; stay on the old origin while C geometry queries (pad->figure, axlText2Lines,
        ; axlDBGetExtents) return the new origin, splitting layers apart on re-sync.
        when(axlDBGetDesign()
            errset(axlDBRefreshId(nil) nil)
        )
        dsn = axlDBGetDesign()
        if(!dsn then
            errMsg = "No Allegro PCB design is currently open."
        else
            scale = boomflow_ibom_toMm()
            unitName = boomflow_ibom_unitName()
            dsnName = or(axlCurrentDesign() dsn->name "unnamed")
            title = if(stringp(titleOverride) && strlen(titleOverride) > 0 then titleOverride else dsnName)
            dateStr = boomflow_ibom_formatDate()

            port = outfile(outJsonPath "w")
            if(!port then
                errMsg = sprintf(nil "Cannot open output JSON path for writing: %s" outJsonPath)
            else
                let((runRes boardExtents)
                    runRes = errset(progn(
                        fprintf(port "{\"spec_version\":1,\"pcbdata\":{\"metadata\":{\"title\":")
                        boomflow_ibom_wStr(port title)
                        fprintf(port ",\"revision\":")
                        boomflow_ibom_wStr(port or(rev ""))
                        fprintf(port ",\"company\":")
                        boomflow_ibom_wStr(port or(company ""))
                        fprintf(port ",\"date\":")
                        boomflow_ibom_wStr(port dateStr)
                        fprintf(port ",\"units\":")
                        boomflow_ibom_wStr(port unitName)
                        fprintf(port "},")

                        boardExtents = boomflow_ibom_writeBoardGeometry(port dsn nil scale)
                        fprintf(port ",")
                        boomflow_ibom_writeDrawingsAndFootprints(port dsn boardExtents nil excludeDNP textsAsSvgPaths nil nil scale)
                        fprintf(port ",")
                        boomflow_ibom_writeCopper(port dsn boardExtents includeCopper includeInnerLayers scale)
                        fprintf(port ",")
                        boomflow_ibom_writeNets(port dsn)
                        fprintf(port "},")
                        boomflow_ibom_writeComponents(port dsn nil nil)
                        fprintf(port "}\n")
                        t
                    ) t)
                    close(port)
                    if(listp(runRes) && car(runRes) then
                        ok = t
                    else
                        errMsg = "SKILL exception occurred while serializing board iBOM JSON."
                    )
                )
            )
        )

        when(stringp(receiptPath) && strlen(receiptPath) > 0
            rpt = outfile(receiptPath "w")
            when(rpt
                if(ok then
                    let((drawPath)
                        drawPath = or(car(errset(axlGetDrawingName() nil)) "")
                        fprintf(rpt "OK\t%s\t%s\t%s\n" or(dsnName "") or(unitName "") drawPath)
                    )
                else
                    fprintf(rpt "ERR\t%s\n" errMsg)
                )
                close(rpt)
            )
        )
        if(ok then "OK" else strcat("ERR:" errMsg))
    )
)

procedure( boomflow_ibom_board_info()
    let((dsn name fPath symCount netCount)
        when(axlDBGetDesign()
            errset(axlDBRefreshId(nil) nil)
        )
        dsn = axlDBGetDesign()
        if(!dsn then
            "NONE"
        else
            name = or(axlCurrentDesign() dsn->name "")
            fPath = or(car(errset(axlGetDrawingName() nil)) "")
            symCount = 0
            foreach(s or(dsn->symbols nil)
                when(s->refdes symCount = symCount + 1)
            )
            netCount = length(or(dsn->nets nil))
            sprintf(nil "OK|%s|%s|%d|%d|%s" name fPath symCount netCount boomflow_ibom_unitName())
        )
    )
)

procedure( boomflow_ibom_clear_temp_hl()
    when(boundp('boomflow_ibom_last_hl) && boomflow_ibom_last_hl
        errset(axlDehighlightObject(boomflow_ibom_last_hl t) nil)
        boomflow_ibom_last_hl = nil
    )
)

procedure( boomflow_ibom_locate_refdes(refdesCsv)
    let((refs dbids found minX minY maxX maxY bb dx dy padX padY)
        if(!axlDBGetDesign() then
            "ERR:NO_DESIGN"
        else
            errset(axlDBRefreshId(nil) nil)
            boomflow_ibom_clear_temp_hl()
            refs = parseString(or(refdesCsv "") ",; \t")
            dbids = nil
            foreach(r refs
                when(strlen(r) > 0
                    found = car(errset(axlDBFindByName('refdes r) nil))
                    when(found
                        when(found->symbol found = found->symbol)
                        dbids = cons(found dbids)
                    )
                )
            )
            if(!dbids then
                "ERR:NOT_FOUND"
            else
                boomflow_ibom_last_hl = dbids
                errset(axlClearDynamics() nil)
                errset(axlHighlightObject(dbids nil) nil)
                if(length(dbids) == 1 then
                    errset(axlZoomToDbid(car(dbids) t) nil)
                else
                    minX = nil
                    foreach(d dbids
                        bb = or(d->bBox car(errset(axlDBGetExtents(d nil) nil)))
                        when(bb
                            if(!minX then
                                minX = float(caar(bb))
                                minY = float(cadar(bb))
                                maxX = float(caadr(bb))
                                maxY = float(cadadr(bb))
                            else
                                when(float(caar(bb)) < minX minX = float(caar(bb)))
                                when(float(cadar(bb)) < minY minY = float(cadar(bb)))
                                when(float(caadr(bb)) > maxX maxX = float(caadr(bb)))
                                when(float(cadadr(bb)) > maxY maxY = float(cadadr(bb)))
                            )
                        )
                    )
                    when(minX
                        dx = max(maxX - minX 1.0)
                        dy = max(maxY - minY 1.0)
                        padX = dx * 0.35
                        padY = dy * 0.35
                        errset(axlWindowBoxSet(list(list(minX - padX minY - padY) list(maxX + padX maxY + padY))) nil)
                    )
                )
                sprintf(nil "OK:%d" length(dbids))
            )
        )
    )
)

procedure( boomflow_ibom_highlight_net(netName)
    let((net)
        if(!axlDBGetDesign() then
            "ERR:NO_DESIGN"
        else
            errset(axlDBRefreshId(nil) nil)
            boomflow_ibom_clear_temp_hl()
            net = car(errset(axlDBFindByName('net netName) nil))
            if(!net then
                "ERR:NOT_FOUND"
            else
                boomflow_ibom_last_hl = net
                errset(axlHighlightObject(net nil) nil)
                errset(axlZoomToDbid(net t) nil)
                "OK"
            )
        )
    )
)
