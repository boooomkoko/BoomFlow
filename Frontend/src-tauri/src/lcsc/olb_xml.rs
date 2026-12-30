use std::{fmt::Write as _, fs, path::Path};

use super::ir::{LcscComponentIr, SymbolGraphic, SymbolPinIr, SymbolUnitIr};

/// Feature flags detected from the target Cadence installation's `olb.xsd`.
/// SPB 16.6's `olb.xsd` omits newer optional attributes such as `charset` on font `Defn`
/// elements; probing the installed schema avoids SPSMI-1 validation errors across 16.6-24.1.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OlbXsdCaps {
    pub has_font_charset: bool,
    pub has_value_if_value_exist: bool,
    pub has_text_justification: bool,
    pub has_package_timezone: bool,
    pub has_package_timestamp: bool,
    pub has_package_pcb_lib: bool,
    pub has_package_pcb_footprint: bool,
    pub has_libpart_cell_name: bool,
    pub has_is_number_visible: bool,
    pub has_default_placed_inst_is_primitive: bool,
    pub has_default_drawn_inst_is_primitive: bool,
    pub has_default_part_field_mapping: bool,
}

impl Default for OlbXsdCaps {
    /// Conservative SPB 16.6-compatible defaults (all omitted fields are optional in 17.2+).
    fn default() -> Self {
        Self {
            has_font_charset: false,
            has_value_if_value_exist: false,
            has_text_justification: true,
            has_package_timezone: true,
            has_package_timestamp: true,
            has_package_pcb_lib: true,
            has_package_pcb_footprint: true,
            has_libpart_cell_name: true,
            has_is_number_visible: true,
            has_default_placed_inst_is_primitive: true,
            has_default_drawn_inst_is_primitive: true,
            has_default_part_field_mapping: true,
        }
    }
}

impl OlbXsdCaps {
    pub fn from_xsd_content(xsd: &str) -> Self {
        let has_attr_or_elem = |name: &str| {
            xsd.contains(&format!(r#"name="{name}""#)) || xsd.contains(&format!("name='{name}'"))
        };
        Self {
            has_font_charset: has_attr_or_elem("charset"),
            has_value_if_value_exist: has_attr_or_elem("ValueIfValueExist"),
            has_text_justification: has_attr_or_elem("textJustification"),
            has_package_timezone: has_attr_or_elem("timezone"),
            has_package_timestamp: has_attr_or_elem("timestamp"),
            has_package_pcb_lib: has_attr_or_elem("pcbLib"),
            has_package_pcb_footprint: has_attr_or_elem("pcbFootprint"),
            has_libpart_cell_name: has_attr_or_elem("CellName"),
            has_is_number_visible: has_attr_or_elem("IsNumberVisible"),
            has_default_placed_inst_is_primitive: has_attr_or_elem("DefaultPlacedInstIsPrimitive"),
            has_default_drawn_inst_is_primitive: has_attr_or_elem("DefaultDrawnInstIsPrimitive"),
            has_default_part_field_mapping: has_attr_or_elem("DefaultPartFieldMapping"),
        }
    }

    pub fn from_xsd_path(xsd_path: Option<&Path>) -> Self {
        xsd_path
            .and_then(|p| fs::read_to_string(p).ok())
            .map(|content| Self::from_xsd_content(&content))
            .unwrap_or_default()
    }
}

/// Renders one or more LCSC components into an OrCAD Capture Library XML document
/// strictly compliant with `<CDSROOT>/tools/capture/tclscripts/capDB/olb.xsd`.
pub fn generate_olb_xml(
    lib_name_attr: &str,
    xsd_path: &str,
    components: &[&LcscComponentIr],
) -> String {
    let caps = if xsd_path.trim().is_empty() {
        OlbXsdCaps::default()
    } else {
        OlbXsdCaps::from_xsd_path(Some(Path::new(xsd_path)))
    };
    generate_olb_xml_with_caps(lib_name_attr, xsd_path, components, &caps)
}

pub fn generate_olb_xml_with_caps(
    lib_name_attr: &str,
    xsd_path: &str,
    components: &[&LcscComponentIr],
    caps: &OlbXsdCaps,
) -> String {
    let mut xml = String::with_capacity(components.len() * 4096 + 2048);

    let _ = writeln!(xml, r#"<?xml version="1.0" encoding="UTF-8" standalone="no" ?>"#);
    if xsd_path.trim().is_empty() {
        let _ = writeln!(
            xml,
            r#"<Lib xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">"#
        );
    } else {
        let _ = writeln!(
            xml,
            r#"<Lib xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="{}">"#,
            xml_escape(xsd_path)
        );
    }

    let _ = writeln!(xml, r#"  <Defn name="{}"/>"#, xml_escape(lib_name_attr));
    write_default_values(&mut xml, caps);

    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_700_000_000);

    for comp in components {
        write_package(&mut xml, comp, now_ts, caps);
    }

    let _ = writeln!(xml, "</Lib>");
    xml
}

fn write_default_values(xml: &mut String, caps: &OlbXsdCaps) {
    let charset_attr = if caps.has_font_charset {
        r#"charset="0" "#
    } else {
        ""
    };
    let _ = writeln!(xml, "  <DefaultValues>");
    let _ = writeln!(xml, "    <Defn/>");
    for idx in 0..24 {
        let (height, width) = if idx == 3 || idx == 4 || idx >= 17 {
            (8, 0)
        } else {
            (-9, 4)
        };
        let _ = writeln!(xml, "    <DefaultFont>");
        let _ = writeln!(
            xml,
            r#"      <Defn {charset_attr}escapement="0" height="{height}" index="{idx}" italic="0" name="Arial" orientation="0" weight="400" width="{width}"/>"#
        );
        let _ = writeln!(xml, "    </DefaultFont>");
    }
    let _ = writeln!(xml, "    <DefaultPageRec>");
    let _ = writeln!(
        xml,
        r#"      <Defn ANSIGridRefs="1" BorderDisplayed="1" BorderPrinted="1" GridRefDisplayed="1" GridRefPrinted="1" HorizontalLabelCount="5" HorizontalLabelIsAscending="1" HorizontalLabelIsChar="1" HorizontalLabelWidth="100" IsMetric="0" PinToPin="100" TitleBlockDisplayed="1" TitleBlockPrinted="1" VerticalLabelCount="4" VerticalLabelIsAscending="0" VerticalLabelIsChar="0" VerticalLabelWidth="100"/>"#
    );
    let _ = writeln!(xml, "    </DefaultPageRec>");
    if caps.has_default_placed_inst_is_primitive {
        let _ = writeln!(
            xml,
            "    <DefaultPlacedInstIsPrimitive><Defn val=\"0\"/></DefaultPlacedInstIsPrimitive>"
        );
    }
    if caps.has_default_drawn_inst_is_primitive {
        let _ = writeln!(
            xml,
            "    <DefaultDrawnInstIsPrimitive><Defn val=\"0\"/></DefaultDrawnInstIsPrimitive>"
        );
    }
    if caps.has_default_part_field_mapping {
        for i in 1..=8 {
            let _ = writeln!(
                xml,
                r#"    <DefaultPartFieldMapping><Defn index="{i}" val="{i}TH PART FIELD"/></DefaultPartFieldMapping>"#
            );
        }
    }
    let _ = writeln!(xml, "  </DefaultValues>");
}

pub(crate) fn package_numbering_mode(unit_count: usize) -> i32 {
    if unit_count <= 1 {
        2 // Single-part (no suffix: U1, R1, C1)
    } else if unit_count <= 26 {
        1 // Multi-part alphabetic (A..Z: U1A, U1B, ...)
    } else {
        0 // Multi-part numeric (-1..-N: U1-1, U1-2, ...)
    }
}

pub(crate) fn unit_device_designator(unit_index: usize, unit_count: usize) -> String {
    if unit_count <= 1 {
        String::new()
    } else if unit_count <= 26 {
        char::from_u32(('A' as u32) + (unit_index as u32))
            .unwrap_or('A')
            .to_string()
    } else {
        format!("-{}", unit_index + 1)
    }
}

pub(crate) fn unit_cell_name(symbol_name: &str, unit: &SymbolUnitIr, unit_count: usize) -> String {
    if unit_count <= 1 {
        symbol_name.to_string()
    } else {
        format!("{}_{}", symbol_name, unit.unit_label)
    }
}

pub(crate) fn unit_display_prop_positions(unit: &SymbolUnitIr) -> (i32, i32, i32) {
    let [bx1, by1, _bx2, by2] = unit.bbox_mil10;
    let min_pin_y = unit
        .pins
        .iter()
        .map(|p| p.hot_y.min(p.start_y))
        .min()
        .unwrap_or(by1);
    let max_pin_y = unit
        .pins
        .iter()
        .map(|p| p.hot_y.max(p.start_y))
        .max()
        .unwrap_or(by2);
    let has_top_pins = unit.pins.iter().any(|p| p.side == "top");
    let has_bottom_pins = unit.pins.iter().any(|p| p.side == "bottom");
    let ref_y = if has_top_pins {
        min_pin_y.min(by1) - 20
    } else {
        by1 - 15
    };
    let val_y = if has_bottom_pins {
        max_pin_y.max(by2) + 20
    } else {
        by2 + 15
    };
    (bx1, ref_y, val_y)
}

fn write_package(xml: &mut String, comp: &LcscComponentIr, timestamp: u64, caps: &OlbXsdCaps) {
    let unit_count = comp.symbol.units.len();
    let is_homogeneous = if unit_count <= 1 { 1 } else { 0 };
    let alphabetic_numbering = package_numbering_mode(unit_count);
    let pkg_name = xml_escape(&comp.symbol_name);
    let fp_name = xml_escape(&comp.footprint_name);
    let refdes = xml_escape(&comp.refdes_prefix);

    let _ = writeln!(xml, "  <Package>");
    let _ = write!(
        xml,
        r#"    <Defn alphabeticNumbering="{alphabetic_numbering}" isHomogeneous="{is_homogeneous}" name="{pkg_name}""#
    );
    if caps.has_package_pcb_footprint {
        let _ = write!(xml, r#" pcbFootprint="{fp_name}""#);
    }
    if caps.has_package_pcb_lib {
        let _ = write!(xml, r#" pcbLib="""#);
    }
    let _ = write!(xml, r#" refdesPrefix="{refdes}""#);
    if caps.has_package_timestamp {
        let _ = write!(xml, r#" timestamp="{timestamp}""#);
    }
    if caps.has_package_timezone {
        let _ = write!(xml, r#" timezone="0""#);
    }
    let _ = writeln!(xml, "/>");

    for unit in &comp.symbol.units {
        let cell_name = unit_cell_name(&comp.symbol_name, unit, unit_count);
        write_lib_part(xml, comp, unit, &cell_name, caps);
    }

    let _ = writeln!(xml, "  </Package>");
}

fn write_lib_part(
    xml: &mut String,
    comp: &LcscComponentIr,
    unit: &SymbolUnitIr,
    cell_name: &str,
    caps: &OlbXsdCaps,
) {
    let [bx1, by1, bx2, by2] = unit.bbox_mil10;
    let (_, ref_y, val_y) = unit_display_prop_positions(unit);

    let _ = writeln!(xml, "    <LibPart>");
    if caps.has_libpart_cell_name {
        let _ = writeln!(xml, r#"      <Defn CellName="{}"/>"#, xml_escape(cell_name));
    } else {
        let _ = writeln!(xml, "      <Defn/>");
    }
    let _ = writeln!(xml, "      <NormalView>");
    let _ = writeln!(xml, r#"        <Defn suffix=".Normal"/>"#);

    write_display_prop(xml, "Part Reference", bx1, ref_y, 1, caps);
    write_display_prop(xml, "Value", bx1, val_y, 1, caps);

    // Rich component metadata properties for Capture BOM & CIS workflows
    write_user_prop(xml, "LCSC", &comp.lcsc_code);
    write_user_prop(xml, "MPN", &comp.mpn);
    write_user_prop(xml, "Manufacturer", &comp.manufacturer);
    write_user_prop(xml, "PCB Footprint", &comp.footprint_name);
    write_user_prop(xml, "Datasheet", &comp.datasheet_url);
    write_user_prop(xml, "Description", &comp.description);
    write_user_prop(xml, "Source", "JLCEDA/EasyEDA");

    let _ = writeln!(xml, r#"        <SymbolColor><Defn val="48"/></SymbolColor>"#);
    let _ = writeln!(
        xml,
        r#"        <SymbolBBox><Defn x1="{bx1}" x2="{bx2}" y1="{by1}" y2="{by2}"/></SymbolBBox>"#
    );
    let _ = writeln!(xml, r#"        <IsPinNumbersVisible><Defn val="1"/></IsPinNumbersVisible>"#);
    let _ = writeln!(xml, r#"        <IsPinNamesRotated><Defn val="1"/></IsPinNamesRotated>"#);
    let pin_names_vis = if unit.pins.is_empty() || unit.pins.iter().any(|p| p.name_visible) {
        1
    } else {
        0
    };
    let _ = writeln!(xml, r#"        <IsPinNamesVisible><Defn val="{pin_names_vis}"/></IsPinNamesVisible>"#);
    let _ = writeln!(xml, r#"        <ContentsLibName><Defn name=""/></ContentsLibName>"#);
    let _ = writeln!(xml, r#"        <ContentsViewName><Defn name=""/></ContentsViewName>"#);
    let _ = writeln!(xml, r#"        <ContentsViewType><Defn type="0"/></ContentsViewType>"#);
    let _ = writeln!(
        xml,
        r#"        <PartValue><Defn name="{}"/></PartValue>"#,
        xml_escape(&comp.mpn)
    );
    let _ = writeln!(
        xml,
        r#"        <Reference><Defn name="{}"/></Reference>"#,
        xml_escape(&comp.refdes_prefix)
    );

    // Vector body graphics
    for graphic in &unit.graphics {
        write_symbol_graphic(xml, graphic, caps);
    }

    // Pins
    for (pos, pin) in unit.pins.iter().enumerate() {
        write_symbol_pin(xml, pin, pos, caps);
    }

    let _ = writeln!(xml, "      </NormalView>");

    // PhysicalPart pin number mapping
    let _ = writeln!(xml, "      <PhysicalPart>");
    let _ = writeln!(xml, "        <Defn/>");
    for (pos, pin) in unit.pins.iter().enumerate() {
        let _ = writeln!(
            xml,
            r#"        <PinNumber><Defn number="{}" position="{pos}"/></PinNumber>"#,
            xml_escape(&pin.number)
        );
    }
    let _ = writeln!(xml, "      </PhysicalPart>");
    let _ = writeln!(xml, "    </LibPart>");
}

fn write_display_prop(
    xml: &mut String,
    name: &str,
    x: i32,
    y: i32,
    disp_val: i32,
    caps: &OlbXsdCaps,
) {
    let just_attr = if caps.has_text_justification {
        r#" textJustification="0""#
    } else {
        ""
    };
    let charset_attr = if caps.has_font_charset {
        r#"charset="0" "#
    } else {
        ""
    };
    let value_if_exist_attr = if caps.has_value_if_value_exist {
        r#"ValueIfValueExist="0" "#
    } else {
        ""
    };
    let _ = writeln!(xml, "        <SymbolDisplayProp>");
    let _ = writeln!(
        xml,
        r#"          <Defn locX="{x}" locY="{y}" name="{}" rotation="0"{just_attr}/>"#,
        xml_escape(name)
    );
    let _ = writeln!(
        xml,
        r#"          <PropFont><Defn {charset_attr}escapement="0" height="-9" italic="0" name="Arial" orientation="0" weight="400" width="4"/></PropFont>"#
    );
    let _ = writeln!(xml, r#"          <PropColor><Defn val="48"/></PropColor>"#);
    let _ = writeln!(
        xml,
        r#"          <PropDispType><Defn {value_if_exist_attr}val="{disp_val}"/></PropDispType>"#
    );
    let _ = writeln!(xml, "        </SymbolDisplayProp>");
}

fn write_user_prop(xml: &mut String, name: &str, val: &str) {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return;
    }
    let _ = writeln!(
        xml,
        r#"        <SymbolUserProp><Defn name="{}" val="{}"/></SymbolUserProp>"#,
        xml_escape(name),
        xml_escape(trimmed)
    );
}

fn write_symbol_graphic(xml: &mut String, graphic: &SymbolGraphic, caps: &OlbXsdCaps) {
    match graphic {
        SymbolGraphic::Rect {
            x1,
            y1,
            x2,
            y2,
            filled: _,
        } => {
            // OrCAD Capture olb.xsd DboGraphicObject::FillStyleT: 0 = Solid, 1 = None (Hollow).
            // Always keep schematic body rectangles hollow (None) so dark-blue solid fill never obscures pin names.
            let _ = writeln!(
                xml,
                r#"        <Rect><Defn fillStyle="1" hatchStyle="0" lineStyle="0" lineWidth="0" x1="{x1}" x2="{x2}" y1="{y1}" y2="{y2}"/></Rect>"#
            );
        }
        SymbolGraphic::Line { x1, y1, x2, y2 } => {
            let _ = writeln!(
                xml,
                r#"        <Line><Defn lineStyle="0" lineWidth="0" x1="{x1}" x2="{x2}" y1="{y1}" y2="{y2}"/></Line>"#
            );
        }
        SymbolGraphic::Polyline { points } => {
            if points.len() < 2 {
                return;
            }
            let _ = writeln!(xml, "        <Polyline>");
            let _ = writeln!(xml, r#"          <Defn lineStyle="0" lineWidth="0"/>"#);
            for p in points {
                let _ = writeln!(
                    xml,
                    r#"          <PolylinePoint><Defn x="{}" y="{}"/></PolylinePoint>"#,
                    p[0], p[1]
                );
            }
            let _ = writeln!(xml, "        </Polyline>");
        }
        SymbolGraphic::Polygon { points, filled } => {
            if points.len() < 3 {
                return;
            }
            // OrCAD Capture olb.xsd: 0 = Solid, 1 = None (Hollow)
            let fill_style = if *filled { 0 } else { 1 };
            let _ = writeln!(xml, "        <Polygon>");
            let _ = writeln!(
                xml,
                r#"          <Defn fillStyle="{fill_style}" hatchStyle="0" lineStyle="0" lineWidth="0"/>"#
            );
            for p in points {
                let _ = writeln!(
                    xml,
                    r#"          <PolygonPoint><Defn x="{}" y="{}"/></PolygonPoint>"#,
                    p[0], p[1]
                );
            }
            let _ = writeln!(xml, "        </Polygon>");
        }
        SymbolGraphic::Ellipse {
            x1,
            y1,
            x2,
            y2,
            filled,
        } => {
            // OrCAD Capture olb.xsd: 0 = Solid, 1 = None (Hollow)
            let fill_style = if *filled { 0 } else { 1 };
            let _ = writeln!(
                xml,
                r#"        <Ellipse><Defn fillStyle="{fill_style}" hatchStyle="0" lineStyle="0" lineWidth="0" x1="{x1}" x2="{x2}" y1="{y1}" y2="{y2}"/></Ellipse>"#
            );
        }
        SymbolGraphic::Arc {
            x1,
            y1,
            x2,
            y2,
            start_x,
            start_y,
            end_x,
            end_y,
        } => {
            let _ = writeln!(
                xml,
                r#"        <Arc><Defn endX="{end_x}" endY="{end_y}" lineStyle="0" lineWidth="0" startX="{start_x}" startY="{start_y}" x1="{x1}" x2="{x2}" y1="{y1}" y2="{y2}"/></Arc>"#
            );
        }
        SymbolGraphic::Text { x, y, text } => {
            let w = (text.chars().count() as i32 * 6).max(20);
            let just_attr = if caps.has_text_justification {
                r#" textJustification="0""#
            } else {
                ""
            };
            let charset_attr = if caps.has_font_charset {
                r#"charset="0" "#
            } else {
                ""
            };
            let _ = writeln!(xml, "        <CommentText>");
            let _ = writeln!(
                xml,
                r#"          <Defn locX="{x}" locY="{y}" name="{}"{just_attr} x1="{x}" x2="{}" y1="{}" y2="{y}"/>"#,
                xml_escape(text),
                x + w,
                y - 10
            );
            let _ = writeln!(
                xml,
                r#"          <TextFont><Defn {charset_attr}escapement="0" height="-9" italic="0" name="Arial" orientation="0" weight="400" width="4"/></TextFont>"#
            );
            let _ = writeln!(xml, "        </CommentText>");
        }
    }
}

/// OrCAD Capture native pin lengths in 10-mil internal units:
/// - Default `Line` (Long, `IsLong=1`): 30 (300 mil = 3 grid steps), matching native
///   `MicroController.olb` / `Connector.olb` / `Amplifier.olb` / `Gate.olb` libraries.
/// - Compact `Short` (`IsLong=0`): 10 (100 mil = 1 grid step), matching native `Discrete.olb`
///   2-4 pin passives/discretes (`R`, `CAP`, `INDUCTOR`, `DIODE`, `MOSFET`).
pub(crate) const ORCAD_LONG_PIN_LEN: i32 = 30;
pub(crate) const ORCAD_SHORT_PIN_LEN: i32 = 10;

pub(crate) fn pin_is_long(pin: &SymbolPinIr) -> i32 {
    let dx = (pin.hot_x - pin.start_x).abs();
    let dy = (pin.hot_y - pin.start_y).abs();
    if dx.max(dy) >= 25 { 1 } else { 0 }
}

fn write_symbol_pin(xml: &mut String, pin: &SymbolPinIr, position: usize, caps: &OlbXsdCaps) {
    let is_long = pin_is_long(pin);
    let vis = if pin.visible { 1 } else { 0 };
    let clk = if pin.is_clock { 1 } else { 0 };
    let dot = if pin.is_inverted { 1 } else { 0 };
    let num_vis = if pin.number_visible { 1 } else { 0 };

    let _ = writeln!(xml, "        <SymbolPinScalar>");
    let _ = writeln!(
        xml,
        r#"          <Defn hotptX="{}" hotptY="{}" name="{}" position="{position}" startX="{}" startY="{}" type="{}" visible="{vis}"/>"#,
        pin.hot_x,
        pin.hot_y,
        xml_escape(&pin.name),
        pin.start_x,
        pin.start_y,
        pin.electrical_type
    );
    let _ = writeln!(xml, r#"          <IsLong><Defn val="{is_long}"/></IsLong>"#);
    let _ = writeln!(xml, r#"          <IsClock><Defn val="{clk}"/></IsClock>"#);
    let _ = writeln!(xml, r#"          <IsDot><Defn val="{dot}"/></IsDot>"#);
    let _ = writeln!(xml, r#"          <IsLeftPointing><Defn val="0"/></IsLeftPointing>"#);
    let _ = writeln!(xml, r#"          <IsRightPointing><Defn val="0"/></IsRightPointing>"#);
    let _ = writeln!(xml, r#"          <IsNetStyle><Defn val="0"/></IsNetStyle>"#);
    let _ = writeln!(xml, r#"          <IsNoConnect><Defn val="0"/></IsNoConnect>"#);
    let _ = writeln!(xml, r#"          <IsGlobal><Defn val="0"/></IsGlobal>"#);
    if caps.has_is_number_visible {
        let _ = writeln!(
            xml,
            r#"          <IsNumberVisible><Defn val="{num_vis}"/></IsNumberVisible>"#
        );
    }
    let _ = writeln!(
        xml,
        r#"          <PinUserProp><Defn name="Order" val="{position}"/></PinUserProp>"#
    );
    let _ = writeln!(xml, "        </SymbolPinScalar>");
}

fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() && c != '\t' => out.push(' '),
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lcsc::ir::{FootprintDimensions, FootprintIr, SymbolIr};

    fn sample_component() -> LcscComponentIr {
        LcscComponentIr {
            lcsc_code: "C2913196".to_string(),
            mpn: "ESP32-S3FN8".to_string(),
            manufacturer: "Espressif".to_string(),
            description: "Wi-Fi MCU".to_string(),
            package_raw: "QFN-56".to_string(),
            footprint_name: "QFN-56".to_string(),
            symbol_name: "ESP32-S3FN8".to_string(),
            refdes_prefix: "U".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: vec![SymbolUnitIr {
                    unit_index: 0,
                    unit_label: "A".to_string(),
                    bbox_mil10: [0, 0, 100, 100],
                    graphics: vec![
                        SymbolGraphic::Rect {
                            x1: 0,
                            y1: 0,
                            x2: 100,
                            y2: 100,
                            filled: false,
                        },
                        SymbolGraphic::Text {
                            x: 10,
                            y: 20,
                            text: "MCU".to_string(),
                        },
                    ],
                    pins: vec![SymbolPinIr {
                        number: "1".to_string(),
                        name: "VDD".to_string(),
                        original_number: None,
                        hot_x: -30,
                        hot_y: 10,
                        start_x: 0,
                        start_y: 10,
                        side: "left".to_string(),
                        electrical_type: 7,
                        visible: true,
                        name_visible: true,
                        number_visible: true,
                        is_clock: false,
                        is_inverted: false,
                    }],
                }],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: vec![],
                holes: vec![],
                graphics: vec![],
                dimensions: FootprintDimensions::default(),
            },
            step_model: None,
            repairs: vec![],
            source_attribution: String::new(),
        }
    }

    #[test]
    fn omits_charset_and_value_if_value_exist_for_spb_166_xsd() {
        let comp = sample_component();
        let xsd_166 = r#"
            <xs:attribute name="escapement" type="xs:long" use="required" />
            <xs:attribute name="textJustification" type="xs:long" use="optional" />
            <xs:attribute name="pcbFootprint" type="xs:string" use="optional" />
            <xs:attribute name="pcbLib" type="xs:string" use="optional" />
            <xs:attribute name="timestamp" type="xs:long" use="optional" />
            <xs:attribute name="timezone" type="xs:long" use="optional" />
            <xs:attribute name="CellName" type="xs:string" use="optional" />
            <xs:element name="IsNumberVisible"/>
            <xs:element name="DefaultPlacedInstIsPrimitive"/>
            <xs:element name="DefaultDrawnInstIsPrimitive"/>
            <xs:element name="DefaultPartFieldMapping"/>
        "#;
        let caps = OlbXsdCaps::from_xsd_content(xsd_166);
        assert!(!caps.has_font_charset);
        assert!(!caps.has_value_if_value_exist);

        let xml = generate_olb_xml_with_caps("test.olb", "olb.xsd", &[&comp], &caps);
        assert!(!xml.contains("charset="));
        assert!(!xml.contains("ValueIfValueExist="));
        assert!(xml.contains(r#"<DefaultFont>"#));
        assert!(xml.contains(r#"<PropFont><Defn escapement="0""#));
        assert!(xml.contains(r#"<TextFont><Defn escapement="0""#));
        assert!(xml.contains(r#"<PropDispType><Defn val="1"/></PropDispType>"#));
    }

    #[test]
    fn includes_charset_when_declared_in_spb_172_xsd() {
        let comp = sample_component();
        let xsd_172 = r#"
            <xs:attribute name="charset" type="xs:long" use="optional" />
            <xs:attribute name="ValueIfValueExist" type="xs:long" use="optional" />
            <xs:attribute name="textJustification" type="xs:long" use="optional" />
            <xs:attribute name="pcbFootprint" type="xs:string" use="optional" />
            <xs:attribute name="pcbLib" type="xs:string" use="optional" />
            <xs:attribute name="timestamp" type="xs:long" use="optional" />
            <xs:attribute name="timezone" type="xs:long" use="optional" />
            <xs:attribute name="CellName" type="xs:string" use="optional" />
            <xs:element name="IsNumberVisible"/>
            <xs:element name="DefaultPlacedInstIsPrimitive"/>
            <xs:element name="DefaultDrawnInstIsPrimitive"/>
            <xs:element name="DefaultPartFieldMapping"/>
        "#;
        let caps = OlbXsdCaps::from_xsd_content(xsd_172);
        assert!(caps.has_font_charset);
        assert!(caps.has_value_if_value_exist);

        let xml = generate_olb_xml_with_caps("test.olb", "olb.xsd", &[&comp], &caps);
        assert!(xml.contains(r#"charset="0""#));
        assert!(xml.contains(r#"ValueIfValueExist="0""#));
    }

    #[test]
    fn clears_refdes_and_value_labels_past_top_and_bottom_pins() {
        let mut comp = sample_component();
        comp.symbol.units[0].pins.push(SymbolPinIr {
            number: "2".to_string(),
            name: "TOP_PIN".to_string(),
            original_number: None,
            hot_x: 50,
            hot_y: -10,
            start_x: 50,
            start_y: 0,
            side: "top".to_string(),
            electrical_type: 4,
            visible: true,
            name_visible: true,
            number_visible: true,
            is_clock: false,
            is_inverted: false,
        });
        comp.symbol.units[0].pins.push(SymbolPinIr {
            number: "3".to_string(),
            name: "BOT_PIN".to_string(),
            original_number: None,
            hot_x: 50,
            hot_y: 110,
            start_x: 50,
            start_y: 100,
            side: "bottom".to_string(),
            electrical_type: 4,
            visible: true,
            name_visible: true,
            number_visible: false,
            is_clock: false,
            is_inverted: false,
        });

        let xml = generate_olb_xml_with_caps("test.olb", "olb.xsd", &[&comp], &OlbXsdCaps::default());
        // Top pin hot_y = -10 => Part Reference at locY = -30
        assert!(xml.contains(r#"locX="0" locY="-30" name="Part Reference""#));
        // Bottom pin hot_y = 110 => Value at locY = 130
        assert!(xml.contains(r#"locX="0" locY="130" name="Value""#));
        // Pin with number_visible=false emits IsNumberVisible val="0"
        assert!(xml.contains(r#"<IsNumberVisible><Defn val="0"/></IsNumberVisible>"#));
    }

    #[test]
    fn uses_alphabetic_or_numeric_numbering_for_multi_part_packages() {
        let single = sample_component();
        let single_xml =
            generate_olb_xml_with_caps("test.olb", "olb.xsd", &[&single], &OlbXsdCaps::default());
        assert!(single_xml.contains(r#"alphabeticNumbering="2" isHomogeneous="1""#));

        // 2-unit heterogeneous component (e.g. C23922 STM32F030C8T6) -> alphabeticNumbering="1"
        let mut two_part = sample_component();
        let mut unit_b = two_part.symbol.units[0].clone();
        unit_b.unit_index = 1;
        unit_b.unit_label = "B".to_string();
        two_part.symbol.is_heterogeneous = true;
        two_part.symbol.units.push(unit_b);
        let two_xml = generate_olb_xml_with_caps(
            "test.olb",
            "olb.xsd",
            &[&two_part],
            &OlbXsdCaps::default(),
        );
        assert!(two_xml.contains(r#"alphabeticNumbering="1" isHomogeneous="0""#));
        assert!(two_xml.contains(r#"CellName="ESP32-S3FN8_A""#));
        assert!(two_xml.contains(r#"CellName="ESP32-S3FN8_B""#));

        // >26-unit SoC -> numeric numbering ("0") so Capture uses -1..-28 instead of ASCII overflow
        let mut huge_soc = sample_component();
        let template = huge_soc.symbol.units[0].clone();
        huge_soc.symbol.is_heterogeneous = true;
        huge_soc.symbol.units = (0..28)
            .map(|i| {
                let mut u = template.clone();
                u.unit_index = i;
                u.unit_label = (i + 1).to_string();
                u
            })
            .collect();
        let huge_xml = generate_olb_xml_with_caps(
            "test.olb",
            "olb.xsd",
            &[&huge_soc],
            &OlbXsdCaps::default(),
        );
        assert!(huge_xml.contains(r#"alphabeticNumbering="0" isHomogeneous="0""#));
        assert!(huge_xml.contains(r#"CellName="ESP32-S3FN8_28""#));
    }

    #[test]
    fn emits_passive_and_deduplicated_pin_names_in_xml_and_dbo_tcl() {
        let mut comp = sample_component();
        comp.symbol.units[0].pins.push(SymbolPinIr {
            number: "8".to_string(),
            name: "VDD".to_string(),
            original_number: None,
            hot_x: -30,
            hot_y: 20,
            start_x: 0,
            start_y: 20,
            side: "left".to_string(),
            electrical_type: 0,
            visible: true,
            name_visible: true,
            number_visible: true,
            is_clock: false,
            is_inverted: false,
        });
        comp.symbol.units[0].pins.push(SymbolPinIr {
            number: "9".to_string(),
            name: "TXD".to_string(),
            original_number: None,
            hot_x: 130,
            hot_y: 10,
            start_x: 100,
            start_y: 10,
            side: "right".to_string(),
            electrical_type: 2,
            visible: true,
            name_visible: true,
            number_visible: true,
            is_clock: false,
            is_inverted: false,
        });

        crate::lcsc::fixer::apply_symbol_pin_options(&mut comp, true, true);

        let xml = generate_olb_xml_with_caps(
            "test.olb",
            "olb.xsd",
            &[&comp],
            &OlbXsdCaps::default(),
        );
        assert!(xml.contains(r#"name="VDD_1" position="0" startX="0" startY="10" type="4""#));
        assert!(xml.contains(r#"name="VDD_8" position="1" startX="0" startY="20" type="4""#));
        assert!(xml.contains(r#"name="TXD" position="2" startX="100" startY="10" type="4""#));

        let tcl = crate::lcsc::olb_builder::generate_dbo_tcl_script(
            Path::new("orDb_Dll_Tcl64.dll"),
            Path::new("test.olb"),
            &[&comp],
            false,
        );
        assert!(tcl.contains(r#"bf_add_pin $mSymbol $mStatus "VDD_1" 4 "#));
        assert!(tcl.contains(r#"bf_add_pin $mSymbol $mStatus "VDD_8" 4 "#));
        assert!(tcl.contains(r#"bf_add_pin $mSymbol $mStatus "TXD" 4 "#));
    }
}
