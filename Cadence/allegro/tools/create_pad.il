;--------????????--------
; 2019-05-15 maintenance notes
;---------------

procedure( boomflow_create_pad_RenamePad(form)
let((ttW ttH ttD1 ttD2)
	case(form->var->padtype
		("padtype_smd"
			if(form->var->unitsel == "mm" then
				ttW = parseString(sprintf(nil "%.2f" form->var->value_W) ".")
				ttH = parseString(sprintf(nil "%.2f" form->var->value_H) ".")
			else
				ttW = parseString(sprintf(nil "%L" form->var->value_W) ".")
				ttH = parseString(sprintf(nil "%L" form->var->value_H) ".")
			)
			cond(
				(form->var->rec_pad
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "smd%sm%s_%sm%s" car(ttW) cadr(ttW) car(ttH) cadr(ttH))
					else
						form->var->pad_name = sprintf(nil "smd%s_%s" car(ttW) car(ttH))
					)
				)
				(form->var->cir_pad
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "ball%sm%s" car(ttW) cadr(ttW))
					else
						form->var->pad_name = sprintf(nil "ball%s" car(ttW))
					)
				)
				(form->var->obl_pad
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "smd%sm%s_%sm%sob" car(ttW) cadr(ttW) car(ttH) cadr(ttH))
					else
						form->var->pad_name = sprintf(nil "smd%s_%sob" car(ttW) car(ttH))
					)
				)
			)
		)
		("padtype_hole"
			if(form->var->unitsel == "mm" then
				ttW = parseString(sprintf(nil "%.2f" form->var->value_W) ".")
				ttH = parseString(sprintf(nil "%.2f" form->var->value_H) ".")
				ttD1 = parseString(sprintf(nil "%.2f" form->var->value_D1) ".")
				ttD2 = parseString(sprintf(nil "%.2f" form->var->value_D2) ".")
			else
				ttW = parseString(sprintf(nil "%L" form->var->value_W) ".")
				ttH = parseString(sprintf(nil "%L" form->var->value_H) ".")
				ttD1 = parseString(sprintf(nil "%.2f" form->var->value_D1) ".")
				ttD2 = parseString(sprintf(nil "%.2f" form->var->value_D2) ".")
			)
			cond(
				(form->var->cir_cir_hole
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "pad%sm%scir%sm%sd" car(ttW) cadr(ttW) car(ttH) cadr(ttH))
					else
						form->var->pad_name = sprintf(nil "pad%scir%sd" car(ttW) car(ttH))
					)
				)
				(form->var->cir_Rec_hole
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "pad%sm%ssq%sm%sd" car(ttW) cadr(ttW) car(ttH) cadr(ttH))
					else
						form->var->pad_name = sprintf(nil "pad%ssq%sd" car(ttW) car(ttH))
					)
				)
				(form->var->cir_oval_hole
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "pad%sm%sx%sm%sob%sm%sd" car(ttW) cadr(ttW) car(ttH) cadr(ttH) car(ttD1) cadr(ttD1))
					else
						form->var->pad_name = sprintf(nil "pad%sx%sob%sd" car(ttW) car(ttH) car(ttD1))
					)
				)
				(form->var->oval_oval_hole
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "pad%sm%sx%sm%sob%sm%sx%sm%sd" car(ttW) cadr(ttW) car(ttH) cadr(ttH) car(ttD1) cadr(ttD1) car(ttD2) cadr(ttD2))
					else
						form->var->pad_name = sprintf(nil "pad%sx%sob%sx%sd" car(ttW) car(ttH) car(ttD1) car(ttD2))
					)
				)
				(form->var->nth_hole
					if(form->var->unitsel == "mm" then
						form->var->pad_name = sprintf(nil "npad%sm%scir" car(ttH) cadr(ttH))
					else
						form->var->pad_name = sprintf(nil "npad%scir" car(ttH))
					)
				)
			)
		)
		("padtype_via"
			if(form->var->unitsel == "mm" then
				ttW = parseString(sprintf(nil "%.2f" form->var->value_W) ".")
				ttH = parseString(sprintf(nil "%.2f" form->var->value_H) ".")
				form->var->pad_name = sprintf(nil "via%sm%s_%sm%s" car(ttW) cadr(ttW) car(ttH) cadr(ttH))
			else
				ttW = parseString(sprintf(nil "%L" form->var->value_W) ".")
				ttH = parseString(sprintf(nil "%L" form->var->value_H) ".")
				form->var->pad_name = sprintf(nil "via%s_%s" car(ttW) car(ttH))
			)
		)
	)
)
)

procedure( boomflow_create_pad_CreateAction(form)
let((ttW ttH ttD1 ttD2 ttS figure file)
	file = nil
	case(form->var->padtype
		("padtype_smd"
			if(form->var->unitsel == "mm" then
				ttW = axlMKS2UU(sprintf(nil "%.2f mm" form->var->value_W))
				ttH = axlMKS2UU(sprintf(nil "%.2f mm" form->var->value_H))
				ttS = axlMKS2UU(sprintf(nil "%.2f mm" form->var->sold_val))
			else
				ttW = axlMKS2UU(sprintf(nil "%L mil" form->var->value_W))
				ttH = axlMKS2UU(sprintf(nil "%L mil" form->var->value_H))
				ttS = axlMKS2UU(sprintf(nil "%L mil" form->var->sold_val))
			)
			cond(
				(form->var->rec_pad
					figure = 'RECTANGLE
					when(ttH == ttW
						figure = 'SQUARE
					)
				)
				(form->var->cir_pad
					figure = 'CIRCLE
					ttH = ttW
				)
				(form->var->obl_pad
					figure = 'OBLONG_X
				)
			)
	    pad_list = cons(make_axlPadStackPad(?layer "TOP" ?type 'REGULAR
	    	?figure figure ?figureSize (ttW:ttH)) nil
	    )
	    pad_list = cons(make_axlPadStackPad(?layer "SOLDERMASK_TOP" ?type 'REGULAR
	    	?figure figure ?figureSize (ttW+ttS):(ttH+ttS)) pad_list
	    )
	    pad_list = cons(make_axlPadStackPad(?layer "PASTEMASK_TOP" ?type 'REGULAR
	    	?figure figure ?figureSize (ttW:ttH)) pad_list
	    )
	    axlDBCreatePadStack(form->var->pad_name nil pad_list t)
			when(axlPadstackToDisk(form->var->pad_name)
				file = strcat(form->var->pad_name ".pad")
			)
		)
		("padtype_hole" | "padtype_via"
			if(form->var->unitsel == "mm" then
				ttW = axlMKS2UU(sprintf(nil "%.2f mm" form->var->value_W))
				ttH = axlMKS2UU(sprintf(nil "%.2f mm" form->var->value_H))
				ttD1 = axlMKS2UU(sprintf(nil "%.2f mm" form->var->value_D1))
				ttD2 = axlMKS2UU(sprintf(nil "%.2f mm" form->var->value_D2))
				ttS = axlMKS2UU(sprintf(nil "%.2f mm" form->var->sold_val))
			else
				ttW = axlMKS2UU(sprintf(nil "%L mil" form->var->value_W))
				ttH = axlMKS2UU(sprintf(nil "%L mil" form->var->value_H))
				ttD1 = axlMKS2UU(sprintf(nil "%L mil" form->var->value_D1))
				ttD2 = axlMKS2UU(sprintf(nil "%L mil" form->var->value_D2))
				ttS = axlMKS2UU(sprintf(nil "%L mil" form->var->sold_val))
			)
			drill_data = make_axlPadStackDrill(?drillDiameter ttD1 ?figure 'CIRCLE
				?drillChar sprintf(nil "%L" ttD1) ?figureSize ttD1:ttD1 ?plating 'PLATED
			)
			cond(
				(form->var->cir_cir_hole || form->var->padtype == "padtype_via"
					figure = 'CIRCLE
					ttH = ttW
				)
				(form->var->cir_Rec_hole
					figure = 'SQUARE
					ttH = ttW
				)
				(form->var->cir_oval_hole
					figure = 'OBLONG_X
				)
				(form->var->oval_oval_hole
					figure = 'OBLONG_X
			    drill_data = make_axlPadStackDrill(?holeType 'OVAL_SLOT ?slotSize ttD2:ttD1
				    ?figure 'OBLONG_X ?drillChar sprintf(nil "%L" ttD1) ?plating 'PLATED
				  )
				)
				(form->var->nth_hole
					drill_data = make_axlPadStackDrill(?drillDiameter ttD1 ?figure 'CIRCLE
						?drillChar sprintf(nil "%L" ttD1) ?figureSize ttD1:ttD1 ?plating 'NON_PLATED
					)
					figure = 'CIRCLE
					ttD1 = ttH
					ttW = ttH
				)
			)
			pad_list = cons(make_axlPadStackPad(?layer "TOP" ?type 'REGULAR
				?figure figure ?figureSize ttW:ttH) nil
			)
			pad_list = cons(make_axlPadStackPad(?layer "DEFAULT INTERNAL" ?type 'REGULAR
				?figure figure ?figureSize ttW:ttH) pad_list
			)
			pad_list = cons(make_axlPadStackPad(?layer "BOTTOM" ?type 'REGULAR
				?figure figure ?figureSize ttW:ttH) pad_list
			)
			unless(ttS == 0
				pad_list = cons(make_axlPadStackPad(?layer "SOLDERMASK_TOP" ?type 'REGULAR
					?figure figure ?figureSize (ttW+ttS):(ttH+ttS)) pad_list
				)
				pad_list = cons(make_axlPadStackPad(?layer "SOLDERMASK_BOTTOM" ?type 'REGULAR
					?figure figure ?figureSize (ttW+ttS):(ttH+ttS)) pad_list
				)
			)
			axlDBCreatePadStack(form->var->pad_name drill_data pad_list t)
			when(axlPadstackToDisk(form->var->pad_name)
				file = strcat(form->var->pad_name ".pad")
			)
		)
	)
	file
)
)

; ============================================================================
; Wrapper functions for Electron Bridge API
; ============================================================================

; Create Pad - Runtime wrapper for Electron/Desktop flow
procedure( boomflow_CreatePad(padType padShape holeShape padName units width height holeDiameter1 holeDiameter2 soldermaskExpansion outputDir)
let((form generatedFile targetFile)
	unless(axlDBGetDesign()
		printf(">>CreatePad failed: no design is open.\n")
		return(nil)
	)

	form = ncons(nil)
	form->var = ncons(nil)

	when(stringp(padType)
		padType = lowerCase(padType)
	)
	when(stringp(padShape)
		padShape = lowerCase(padShape)
	)
	when(stringp(holeShape)
		holeShape = lowerCase(holeShape)
	)
	when(stringp(units)
		units = lowerCase(units)
	)
	when(padName == nil
		padName = ""
	)
	unless(stringp(padName)
		padName = sprintf(nil "%L" padName)
	)

	when(stringp(width)
		width = atof(width)
	)
	when(stringp(height)
		height = atof(height)
	)
	when(stringp(holeDiameter1)
		holeDiameter1 = atof(holeDiameter1)
	)
	when(stringp(holeDiameter2)
		holeDiameter2 = atof(holeDiameter2)
	)
	when(stringp(soldermaskExpansion)
		soldermaskExpansion = atof(soldermaskExpansion)
	)
	unless(numberp(width) && width > 0
		printf(">>CreatePad invalid width: %L\n" width)
		return(nil)
	)
	unless(numberp(height) && height > 0
		printf(">>CreatePad invalid height: %L\n" height)
		return(nil)
	)
	unless(numberp(holeDiameter1) && holeDiameter1 > 0
		holeDiameter1 = 0.0
	)
	unless(numberp(holeDiameter2) && holeDiameter2 > 0
		holeDiameter2 = 0.0
	)
	unless(numberp(soldermaskExpansion) && soldermaskExpansion >= 0
		soldermaskExpansion = 0.0
	)

	unless(units == "mm" || units == "mil"
		units = "mil"
	)
	form->var->unitsel = units
	form->var->value_W = width
	form->var->value_H = height
	form->var->value_D1 = holeDiameter1
	form->var->value_D2 = holeDiameter2
	form->var->sold_val = soldermaskExpansion

	form->var->padtype = "padtype_smd"
	when(padType == "hole"
		form->var->padtype = "padtype_hole"
	)
	when(padType == "via"
		form->var->padtype = "padtype_via"
	)

	form->var->rec_pad = nil
	form->var->cir_pad = nil
	form->var->obl_pad = nil
	form->var->cir_cir_hole = nil
	form->var->cir_Rec_hole = nil
	form->var->cir_oval_hole = nil
	form->var->oval_oval_hole = nil
	form->var->nth_hole = nil

	case(form->var->padtype
		("padtype_smd"
			cond(
				(padShape == "circle"
					form->var->cir_pad = t
				)
				(padShape == "oblong"
					form->var->obl_pad = t
				)
				(t
					form->var->rec_pad = t
				)
			)
		)
		("padtype_hole"
			cond(
				(holeShape == "rectangle"
					form->var->cir_Rec_hole = t
				)
				(holeShape == "oval"
					form->var->cir_oval_hole = t
				)
				(t
					form->var->cir_cir_hole = t
				)
			)
		)
		("padtype_via"
			form->var->cir_cir_hole = t
			form->var->sold_val = 0.0
		)
	)

	when(form->var->padtype == "padtype_smd" && form->var->cir_pad
		form->var->value_H = form->var->value_W
	)
	when(form->var->padtype != "padtype_smd"
		unless(numberp(form->var->value_D1) && form->var->value_D1 > 0
			printf(">>CreatePad invalid hole diameter D1: %L\n" form->var->value_D1)
			return(nil)
		)
	)

	when(padName != ""
		form->var->pad_name = lowerCase(padName)
	)
	when(!form->var->pad_name || form->var->pad_name == ""
		boomflow_create_pad_RenamePad(form)
	)
	unless(form->var->pad_name && form->var->pad_name != ""
		printf(">>CreatePad pad name is empty.\n")
		return(nil)
	)

	unless(outputDir && outputDir != "" && isDir(outputDir)
		printf(">>CreatePad output directory invalid: %L\n" outputDir)
		return(nil)
	)

	targetFile = strcat(outputDir "/" form->var->pad_name ".pad")
	generatedFile = boomflow_create_pad_CreateAction(form)
	unless(generatedFile && isFile(generatedFile)
		when(isFile(targetFile)
			return(strcat("EXISTS:" targetFile))
		)
		printf(">>CreatePad generation failed.\n")
		return(nil)
	)

	when(isFile(targetFile)
		deleteFile(generatedFile)
		return(strcat("EXISTS:" targetFile))
	)
	unless(axlOSFileMove(generatedFile targetFile)
		if(axlOSFileCopy(generatedFile targetFile nil) then
			deleteFile(generatedFile)
		else
			printf(">>CreatePad move failed: %L -> %L\n" generatedFile targetFile)
			return(nil)
		)
	)
	targetFile
)
)
