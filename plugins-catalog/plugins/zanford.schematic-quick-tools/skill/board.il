procedure( zanford_schematic_quick_tools_string(s)
  bf_json_encode_string(if(stringp(s) then s else ""))
)

procedure( zanford_schematic_quick_tools_board(args)
prog((db rows pins pkg uid val partName fields pads xy bb sym place)
  db = axlDBGetDesign()
  unless(db return(bf_err("NO_BOARD" "Open an Allegro design")))
  foreach(comp db->components
    when(bf_should_cancel() return(bf_err("CANCELLED" "Stopped")))
    pins = nil
    pads = nil
    sym = comp->symbol
    place = "null"
    when(sym && sym->xy
      xy = sym->xy
      place = sprintf(nil "{\"x\":%.6f,\"y\":%.6f,\"angle\":%.3f,\"side\":\"%s\"}"
        float(car(xy)) float(cadr(xy)) float(or(sym->rotation 0))
        if(sym->isMirrored then "BOTTOM" else "TOP"))
    )
    foreach(pin comp->pins
      when(sym && pin->xy && pin->bBox
        bb = pin->bBox
        pads = cons(sprintf(nil "[%s,%.6f,%.6f,%.6f,%.6f]"
          zanford_schematic_quick_tools_string(pin->number) float(car(pin->xy)) float(cadr(pin->xy))
          float(caadr(bb)-caar(bb)) float(cadadr(bb)-cadar(bb))) pads)
      )
      pins = cons(sprintf(nil "[%s,%s]" zanford_schematic_quick_tools_string(pin->number)
        zanford_schematic_quick_tools_string(when(pin->net pin->net->name))) pins)
    )
    uid = when(comp->prop comp->prop->REUSE_ID)
    pkg = when(comp->symbol comp->symbol->name)
    fields = when(comp->compdef comp->compdef->prop)
    val = when(comp->prop comp->prop->VALUE)
    unless(stringp(val) && val != "" val = when(fields fields->VALUE))
    partName = when(fields fields->PART_NAME)
    rows = cons(sprintf(nil "{\"ref\":%s,\"uid\":%s,\"footprint\":%s,\"value\":%s,\"partName\":%s,\"device\":%s,\"pins\":[%s],\"place\":%s,\"pads\":[%s]}"
      zanford_schematic_quick_tools_string(comp->name) zanford_schematic_quick_tools_string(uid) zanford_schematic_quick_tools_string(pkg)
      zanford_schematic_quick_tools_string(val) zanford_schematic_quick_tools_string(partName) zanford_schematic_quick_tools_string(comp->deviceType)
      buildString(pins ",") place buildString(pads ",")) rows)
  )
  return(bf_ok(sprintf(nil "{\"board\":%s,\"units\":%s,\"parts\":[%s]}"
    zanford_schematic_quick_tools_string(axlCurrentDesign()) zanford_schematic_quick_tools_string(car(axlDBGetDesignUnits())) buildString(rows ","))))
))
