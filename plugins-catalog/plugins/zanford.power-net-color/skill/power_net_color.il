; =============================================================================
; BoomFlow Community Plugin: zanford.power-net-color
; File: skill/power_net_color.il
; Pure 7-bit ASCII, Cadence SPB 16.6 - 25.1 compatible.
; =============================================================================

procedure( zanford_power_net_color_arg(args key defaultVal)
let((val)
	if(tablep(args) then
		if(isCallable('bf_json_obj_get) then
			bf_json_obj_get(args key defaultVal)
		else
			val = args[key]
			if(val == nil || val == '__bf_json_missing__ then defaultVal else val)
		)
	else
		defaultVal
	)
)
)

procedure( zanford_power_net_color_bool(val fallback)
	cond(
		(val == t t)
		(val == 'bf_json_false nil)
		(val == nil fallback)
		(numberp(val) val != 0)
		(stringp(val)
			cond(
				(member(lowerCase(val) '("true" "1" "yes" "on")) t)
				(member(lowerCase(val) '("false" "0" "no" "off")) nil)
				(t fallback)
			)
		)
		(t fallback)
	)
)

procedure( zanford_power_net_color_int(val fallback minV maxV)
let((parsed res)
	res = cond(
		(fixp(val) val)
		(floatp(val) round(val))
		(stringp(val)
			parsed = errset(atoi(val) nil)
			if(parsed && fixp(car(parsed)) then car(parsed) else fallback)
		)
		(t fallback)
	)
	when(res < minV res = minV)
	when(res > maxV res = maxV)
	res
)
)

procedure( zanford_power_net_color_esc(str)
let((out ch)
	if(!stringp(str) then
		""
	else
		out = ""
		for(i 1 strlen(str)
			ch = substring(str i 1)
			cond(
				(ch == "\\" out = strcat(out "\\\\"))
				(ch == "\"" out = strcat(out "\\\""))
				(ch == "\n" out = strcat(out "\\n"))
				(ch == "\r" out = strcat(out "\\r"))
				(ch == "\t" out = strcat(out "\\t"))
				(t out = strcat(out ch))
			)
		)
		out
	)
)
)

procedure( zanford_power_net_color_q(str)
	sprintf(nil "\"%s\"" zanford_power_net_color_esc(str))
)

procedure( zanford_power_net_color_classify(upName)
	cond(
		((rexMatchp("GND" upName) || rexMatchp("VSS" upName) || rexMatchp("KL31" upName) ||
		  rexMatchp("EARTH" upName) || rexMatchp("CHASSIS" upName) || upName == "PE")
			list("gnd" 34)
		)
		((rexMatchp("24V" upName) || rexMatchp("12V" upName) || rexMatchp("VBAT" upName) ||
		  rexMatchp("KL30" upName) || rexMatchp("KL15" upName) || rexMatchp("VIN" upName) ||
		  rexMatchp("VSYS" upName))
			list("hv" 47)
		)
		((rexMatchp("5V" upName) || rexMatchp("5P0" upName) || rexMatchp("VBUS" upName) ||
		  rexMatchp("VCC5" upName) || rexMatchp("VDD5" upName))
			list("5v" 21)
		)
		((rexMatchp("3V3" upName) || rexMatchp("3\\.3V" upName) || rexMatchp("3P3" upName) ||
		  rexMatchp("VCC3" upName) || rexMatchp("VDD3" upName))
			list("3v3" 22)
		)
		((rexMatchp("1V8" upName) || rexMatchp("1V5" upName) || rexMatchp("1V2" upName) ||
		  rexMatchp("1V0" upName) || rexMatchp("0V9" upName) || rexMatchp("2V5" upName) ||
		  rexMatchp("VCORE" upName))
			list("low_v" 43)
		)
		((rexMatchp("VCC" upName) || rexMatchp("VDD" upName) || rexMatchp("VPP" upName) ||
		  rexMatchp("VREF" upName) || rexMatchp("VOUT" upName) || rexMatchp("PWR" upName))
			list("power" 41)
		)
		(t nil)
	)
)

procedure( zanford_power_net_color_run(args)
prog((design designName mode clearFirst rulesStr limit nets n nName upName cls
      rowsJson rowCnt coloredCnt colorBuckets rules token parts pat cIdx)
	design = car(errset(axlDBGetDesign() nil))
	unless(design
		return(bf_err("NO_DESIGN_OPEN" "No active Allegro board design is open."))
	)

	designName = or(design->name car(errset(axlCurrentDesign() nil)) "unnamed.brd")
	mode = zanford_power_net_color_arg(args "mode" "auto_color")
	unless(stringp(mode) && mode != "" mode = "auto_color")
	clearFirst = zanford_power_net_color_bool(zanford_power_net_color_arg(args "clearFirst" t) t)
	rulesStr = zanford_power_net_color_arg(args "customRules" "GND=34|12V=47|5V=21|3V3=22|1V8=43|VCC=41")
	unless(stringp(rulesStr) rulesStr = "")
	limit = zanford_power_net_color_int(zanford_power_net_color_arg(args "limit" 200) 200 1 1000)

	nets = car(errset(design->nets nil))
	rowsJson = nil
	rowCnt = 0
	coloredCnt = 0

	if(mode == "clear" then
		errset(axlDehighlightObject(nets t) nil)
		when(getd('axlClearObjectCustomColor)
			errset(axlClearObjectCustomColor(nets) nil)
		)
		errset(axlVisibleUpdate(t) nil)
		errset(axlFlushDisplay() nil)
		return(bf_ok(strcat(
			"{\"summary\":{\"designName\":" zanford_power_net_color_q(designName)
			",\"mode\":\"clear\",\"totalNets\":" sprintf(nil "%d" length(nets))
			",\"coloredNets\":0},\"rows\":[]}"
		)))
	)

	when(clearFirst && mode != "scan"
		errset(axlDehighlightObject(nets t) nil)
		when(getd('axlClearObjectCustomColor)
			errset(axlClearObjectCustomColor(nets) nil)
		)
	)

	if(mode == "custom_rules" then
		rules = nil
		foreach(token parseString(rulesStr "|,;\r\n")
			parts = parseString(token "=")
			when(length(parts) == 2
				pat = upperCase(car(parts))
				cIdx = zanford_power_net_color_int(cadr(parts) 0 1 192)
				when(pat != "" && cIdx > 0
					rules = append1(rules list(pat cIdx))
				)
			)
		)
		when(null(rules)
			return(bf_err("INVALID_RULES" "Provide at least one rule in PATTERN=COLOR_INDEX format (e.g. GND=34|3V3=22)."))
		)
		foreach(r rules
			when(isCallable('bf_should_cancel) && bf_should_cancel()
				return(bf_err("CANCELLED" "Power net coloring cancelled by user."))
			)
			let((p c bucket)
				p = car(r)
				c = cadr(r)
				bucket = nil
				foreach(n nets
					nName = car(errset(n->name nil))
					when(stringp(nName) && nName != "" && nindex(upperCase(nName) p)
						bucket = cons(n bucket)
						when(rowCnt < limit
							rowsJson = append1(rowsJson strcat(
								"{\"net\":" zanford_power_net_color_q(nName)
								",\"group\":" zanford_power_net_color_q(p)
								",\"colorIndex\":" sprintf(nil "%d" c) "}"
							))
							rowCnt = rowCnt + 1
						)
					)
				)
				when(bucket
					errset(axlCustomColorObject(bucket c) nil)
					coloredCnt = coloredCnt + length(bucket)
				)
			)
		)
	else
		colorBuckets = makeTable("zanfordPwrBuckets" nil)
		foreach(n nets
			when(isCallable('bf_should_cancel) && bf_should_cancel()
				return(bf_err("CANCELLED" "Power net scan cancelled by user."))
			)
			nName = car(errset(n->name nil))
			when(stringp(nName) && nName != ""
				upName = upperCase(nName)
				cls = zanford_power_net_color_classify(upName)
				when(cls
					cIdx = cadr(cls)
					colorBuckets[cIdx] = cons(n colorBuckets[cIdx])
					when(rowCnt < limit
						rowsJson = append1(rowsJson strcat(
							"{\"net\":" zanford_power_net_color_q(nName)
							",\"group\":" zanford_power_net_color_q(car(cls))
							",\"colorIndex\":" sprintf(nil "%d" cIdx) "}"
						))
						rowCnt = rowCnt + 1
					)
				)
			)
		)
		when(mode == "auto_color"
			foreach(k colorBuckets
				when(colorBuckets[k]
					errset(axlCustomColorObject(colorBuckets[k] k) nil)
					coloredCnt = coloredCnt + length(colorBuckets[k])
				)
			)
		)
	)

	when(mode != "scan"
		errset(axlVisibleUpdate(t) nil)
		errset(axlFlushDisplay() nil)
	)

	return(bf_ok(strcat(
		"{\"summary\":{\"designName\":" zanford_power_net_color_q(designName)
		",\"mode\":" zanford_power_net_color_q(mode)
		",\"totalNets\":" sprintf(nil "%d" length(nets))
		",\"matchedRows\":" sprintf(nil "%d" rowCnt)
		",\"coloredNets\":" sprintf(nil "%d" coloredCnt)
		"},\"rows\":[" buildString(rowsJson ",") "]}"
	)))
)
)
