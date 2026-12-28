//! Built-in realistic multi-layer PCB demo boards & analytical verification benchmark
//! for the BoomFlow 2.5D DC IR Drop & Via Current Solver.
//!
//! Enables instant zero-Cadence evaluation, 3D visualization showcase, and live
//! closed-form solver accuracy calibration directly inside the workbench.

use super::{
    group_pins_into_components, DcIrDemoInfo, DcIrLayerSpec, DcIrNetGeometry, DcIrPin,
    DcIrPolygon, DcIrTerminalRole, DcIrTrace, DcIrVia,
};

pub fn list_demos() -> Vec<DcIrDemoInfo> {
    vec![
        DcIrDemoInfo {
            id: "buck_4l_3v3_8a".to_string(),
            name: "4L Buck 3.3V / 8A 高密主板 (含瓶颈与过流孔)".to_string(),
            subtitle: "4-Layer · TOP/PWR/BOT · 反焊盘挖空群 + 窄颈瓶颈 + BGA 双负载".to_string(),
            layer_count: 4,
            net_name: "VDD_3V3_MAIN".to_string(),
            nominal_voltage_v: 3.3,
            total_current_a: 8.0,
            is_benchmark: false,
        },
        DcIrDemoInfo {
            id: "soc_6l_hdi_vcore_15a".to_string(),
            name: "6L HDI SoC VDD_CORE 0.9V / 15A (盲埋孔双内电层)".to_string(),
            subtitle: "6-Layer HDI · 双相 DrMOS VRM → L3/L5 并联电源层 → 核心 BGA 阵列".to_string(),
            layer_count: 6,
            net_name: "VDD_SOC_0V9".to_string(),
            nominal_voltage_v: 0.9,
            total_current_a: 15.0,
            is_benchmark: false,
        },
        DcIrDemoInfo {
            id: "analytical_strip_5a".to_string(),
            name: "科学解析校准板 (20×10mm 1oz 铜箔 · 5A 闭式解)".to_string(),
            subtitle: "闭式理论解 V_drop = 4.926 mV (20°C) · 现场校验求解器数学精度".to_string(),
            layer_count: 2,
            net_name: "CAL_STRIP_5A".to_string(),
            nominal_voltage_v: 3.3,
            total_current_a: 5.0,
            is_benchmark: true,
        },
    ]
}

fn rect_ring(x1: f64, y1: f64, x2: f64, y2: f64) -> Vec<[f64; 2]> {
    vec![[x1, y1], [x2, y1], [x2, y2], [x1, y2]]
}

fn circle_ring(cx: f64, cy: f64, r: f64, segs: usize) -> Vec<[f64; 2]> {
    (0..segs)
        .map(|i| {
            let a = (i as f64) * std::f64::consts::TAU / (segs as f64);
            [cx + r * a.cos(), cy + r * a.sin()]
        })
        .collect()
}

pub fn build_demo_geometry(demo_id: &str) -> Option<DcIrNetGeometry> {
    match demo_id {
        "buck_4l_3v3_8a" => Some(build_buck_4l_demo()),
        "soc_6l_hdi_vcore_15a" => Some(build_soc_6l_hdi_demo()),
        "analytical_strip_5a" => Some(build_analytical_strip_benchmark()),
        _ => None,
    }
}

/// Demo 1: Realistic 4-layer 64x44mm Buck 3.3V / 8A power delivery plane
/// showing copper bottleneck around mounting hole & BGA antipad "Swiss cheese",
/// overloaded via transitions, and multi-load IR gradient.
fn build_buck_4l_demo() -> DcIrNetGeometry {
    let layers = vec![
        DcIrLayerSpec {
            index: 0,
            name: "TOP".to_string(),
            thickness_mm: 0.035, // 1 oz
            z_mm: 0.0175,
            dielectric_below_mm: 0.21,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 1,
            name: "GND_L2".to_string(),
            thickness_mm: 0.035,
            z_mm: 0.2625,
            dielectric_below_mm: 1.06,
            is_plane: true,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 2,
            name: "PWR_L3".to_string(),
            thickness_mm: 0.035, // 1 oz inner power plane
            z_mm: 1.3575,
            dielectric_below_mm: 0.21,
            is_plane: true,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 3,
            name: "BOTTOM".to_string(),
            thickness_mm: 0.035,
            z_mm: 1.6025,
            dielectric_below_mm: 0.0,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
    ];

    // Layer 0 (TOP): Buck inductor output island + SoC U1 decoupling island + DDR PMIC island
    let top_vrm_island = DcIrPolygon {
        layer_index: 0,
        outer: vec![
            [4.0, 14.0],
            [18.5, 14.0],
            [18.5, 29.0],
            [4.0, 29.0],
        ],
        holes: vec![],
    };
    let top_soc_island = DcIrPolygon {
        layer_index: 0,
        outer: vec![
            [38.0, 15.0],
            [56.0, 15.0],
            [56.0, 32.0],
            [38.0, 32.0],
        ],
        holes: vec![
            rect_ring(44.5, 21.0, 49.5, 26.0), // Inner ground cutout under BGA center
        ],
    };
    let top_aux_island = DcIrPolygon {
        layer_index: 0,
        outer: rect_ring(42.0, 4.5, 58.0, 11.5),
        holes: vec![],
    };

    // Layer 2 (PWR_L3): Main inner power plane with realistic Swiss-cheese antipads & slot necking!
    let mut pwr_holes: Vec<Vec<[f64; 2]>> = vec![
        // Large mechanical cutout + PCIe high-speed keepout slot creating an iconic bottleneck!
        rect_ring(24.0, 25.0, 34.5, 39.5),
        rect_ring(24.0, 3.0, 34.5, 16.5),
        // Mounting hole keepout
        circle_ring(56.0, 37.0, 2.8, 16),
    ];
    // Swiss-cheese antipad via perforations from non-power signals passing through L3
    for row in 0..3 {
        for col in 0..4 {
            let hx = 25.5 + (col as f64) * 2.4;
            let hy = 18.2 + (row as f64) * 2.3;
            if !(row == 1 && (col == 1 || col == 2)) {
                pwr_holes.push(circle_ring(hx, hy, 0.58, 12));
            }
        }
    }
    let pwr_main_plane = DcIrPolygon {
        layer_index: 2,
        outer: vec![
            [4.0, 3.5],
            [60.0, 3.5],
            [60.0, 40.5],
            [4.0, 40.5],
        ],
        holes: pwr_holes,
    };

    // Layer 3 (BOTTOM): Secondary return/load copper island for U3 RF/PHY module
    let bot_phy_island = DcIrPolygon {
        layer_index: 3,
        outer: rect_ring(36.0, 4.0, 58.5, 13.5),
        holes: vec![circle_ring(46.0, 8.8, 1.1, 12)],
    };

    let traces = vec![
        // Narrow auxiliary copper trace feeding U2 on TOP (intentional high-J trace)
        DcIrTrace {
            layer_index: 0,
            x1: 45.0,
            y1: 15.0,
            x2: 45.0,
            y2: 11.0,
            width_mm: 0.75,
        },
        DcIrTrace {
            layer_index: 0,
            x1: 47.0,
            y1: 15.0,
            x2: 47.0,
            y2: 11.0,
            width_mm: 0.75,
        },
    ];

    let mut vias = Vec::new();
    let mut vid = 1usize;
    let mut push_via = |x: f64, y: f64, drill: f64, pad: f64, s: usize, e: usize, ps: &str| {
        vias.push(DcIrVia {
            id: format!("V{vid}"),
            padstack: ps.to_string(),
            x_mm: x,
            y_mm: y,
            drill_mm: drill,
            pad_mm: pad,
            start_layer: s,
            end_layer: e,
            estimated_drill: false,
        });
        vid += 1;
    };

    // VRM -> PWR_L3 via cluster (only 4 vias for 8A -> deliberate via overload teaching case!)
    for &(vx, vy) in &[
        (16.0, 18.0),
        (16.0, 21.5),
        (16.0, 25.0),
        (13.0, 21.5),
    ] {
        push_via(vx, vy, 0.30, 0.60, 0, 3, "VIA12_24");
    }

    // PWR_L3 -> TOP SoC U1 via cluster (8 vias around BGA perimeter)
    for &(vx, vy) in &[
        (40.0, 17.5),
        (40.0, 21.5),
        (40.0, 25.5),
        (40.0, 29.5),
        (46.0, 17.0),
        (52.0, 17.5),
        (52.0, 23.5),
        (52.0, 29.5),
    ] {
        push_via(vx, vy, 0.30, 0.60, 0, 3, "VIA12_24");
    }

    // PWR_L3 -> BOTTOM U3 PHY via cluster (3 vias)
    for &(vx, vy) in &[(40.5, 7.2), (40.5, 10.2), (53.5, 8.8)] {
        push_via(vx, vy, 0.25, 0.52, 0, 3, "VIA10_20");
    }

    // Component pins
    let mut pins = Vec::new();
    // VRM: Buck Inductor L1 on TOP
    for (idx, &(px, py)) in [(8.5, 18.5), (8.5, 24.5)].iter().enumerate() {
        pins.push(DcIrPin {
            refdes: "L1".to_string(),
            pin_number: format!("{}", idx + 1),
            comp_value: "2.2uH/12A BUCK".to_string(),
            package_name: "IND_1010".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 3.4,
            height_mm: 3.2,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "rounded_rect".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    // Sink 1: Main SoC U1 on TOP (5.5A)
    for (idx, &(px, py)) in [
        (43.0, 19.0),
        (47.0, 19.0),
        (51.0, 19.0),
        (43.0, 28.0),
        (47.0, 28.0),
        (51.0, 28.0),
    ]
    .iter()
    .enumerate()
    {
        pins.push(DcIrPin {
            refdes: "U1".to_string(),
            pin_number: format!("G{}", idx + 1),
            comp_value: "SOC_ARM_A55".to_string(),
            package_name: "BGA484_15X15".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 1.0,
            height_mm: 1.0,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "circle".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    // Sink 2: Aux DDR/IO U2 on TOP (1.0A)
    for (idx, &(px, py)) in [(52.5, 6.8), (55.5, 6.8)].iter().enumerate() {
        pins.push(DcIrPin {
            refdes: "U2".to_string(),
            pin_number: format!("{}", idx + 1),
            comp_value: "LPDDR4X_IO".to_string(),
            package_name: "FBGA200".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 1.2,
            height_mm: 1.2,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "circle".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    // Sink 3: Bottom PHY/Transceiver U3 on BOTTOM (1.5A)
    for (idx, &(px, py)) in [(52.0, 6.5), (55.0, 10.5)].iter().enumerate() {
        pins.push(DcIrPin {
            refdes: "U3".to_string(),
            pin_number: format!("{}", idx + 1),
            comp_value: "ETH_2.5G_PHY".to_string(),
            package_name: "QFN48_7X7".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 1.4,
            height_mm: 1.4,
            start_layer: 3,
            end_layer: 3,
            is_through: false,
            shape: "rounded_rect".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    let mut components = group_pins_into_components(&pins);
    for c in &mut components {
        match c.refdes.as_str() {
            "L1" => {
                c.guessed_role = DcIrTerminalRole::Vrm;
                c.suggested_current_a = 0.0;
            }
            "U1" => {
                c.guessed_role = DcIrTerminalRole::Sink;
                c.suggested_current_a = 5.5;
            }
            "U2" => {
                c.guessed_role = DcIrTerminalRole::Sink;
                c.suggested_current_a = 1.0;
            }
            "U3" => {
                c.guessed_role = DcIrTerminalRole::Sink;
                c.suggested_current_a = 1.5;
            }
            _ => {}
        }
    }

    let shape_count = 5;
    let trace_count = traces.len();
    let via_count = vias.len();
    let pin_count = pins.len();

    DcIrNetGeometry {
        source_id: "demo:buck_4l_3v3_8a".to_string(),
        is_demo: true,
        design_name: "DEMO_4L_BUCK_3V3_8A.brd".to_string(),
        design_path: String::new(),
        net_name: "VDD_3V3_MAIN".to_string(),
        nominal_voltage_v: 3.3,
        board_bbox_mm: [0.0, 0.0, 64.0, 44.0],
        layers,
        shapes: vec![
            top_vrm_island,
            top_soc_island,
            top_aux_island,
            pwr_main_plane,
            bot_phy_island,
        ],
        traces,
        vias,
        pins,
        shape_count,
        trace_count,
        via_count,
        pin_count,
        components,
        notes: vec![
            "Built-in 4-layer realistic power plane showcasing L3 slot necking, Swiss-cheese antipads, and VRM via cluster bottleneck.".to_string(),
        ],
        analytical_drop_mv: None,
    }
}

/// Demo 2: 6-Layer HDI SoC VDD_CORE 0.9V / 15A with dual DrMOS VRM phases,
/// parallel L3 + L5 inner power planes, and stacked blind/through vias.
fn build_soc_6l_hdi_demo() -> DcIrNetGeometry {
    let layers = vec![
        DcIrLayerSpec {
            index: 0,
            name: "TOP".to_string(),
            thickness_mm: 0.035,
            z_mm: 0.0175,
            dielectric_below_mm: 0.10,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 1,
            name: "GND_L2".to_string(),
            thickness_mm: 0.035,
            z_mm: 0.1525,
            dielectric_below_mm: 0.20,
            is_plane: true,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 2,
            name: "PWR_L3".to_string(),
            thickness_mm: 0.070, // 2 oz heavy inner plane
            z_mm: 0.4050,
            dielectric_below_mm: 0.65,
            is_plane: true,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 3,
            name: "SIG_L4".to_string(),
            thickness_mm: 0.035,
            z_mm: 1.1075,
            dielectric_below_mm: 0.20,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 4,
            name: "PWR_L5".to_string(),
            thickness_mm: 0.070, // 2 oz heavy inner plane
            z_mm: 1.3600,
            dielectric_below_mm: 0.10,
            is_plane: true,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 5,
            name: "BOTTOM".to_string(),
            thickness_mm: 0.035,
            z_mm: 1.5125,
            dielectric_below_mm: 0.0,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
    ];

    let shapes = vec![
        // TOP: Dual-phase DrMOS VRM output island (left) + SoC core BGA power island (right)
        DcIrPolygon {
            layer_index: 0,
            outer: rect_ring(4.0, 8.0, 20.0, 42.0),
            holes: vec![rect_ring(10.0, 22.0, 14.0, 28.0)],
        },
        DcIrPolygon {
            layer_index: 0,
            outer: rect_ring(40.0, 12.0, 66.0, 38.0),
            holes: vec![],
        },
        // L3 PWR_L3: Upper parallel power plane with asymmetric cutout
        DcIrPolygon {
            layer_index: 2,
            outer: rect_ring(4.0, 5.0, 68.0, 45.0),
            holes: vec![
                rect_ring(26.0, 6.0, 36.0, 22.0),
                circle_ring(30.0, 30.0, 2.2, 16),
                circle_ring(34.0, 36.0, 1.8, 16),
            ],
        },
        // L5 PWR_L5: Lower parallel power plane (routed around opposite side cutout)
        DcIrPolygon {
            layer_index: 4,
            outer: rect_ring(4.0, 5.0, 68.0, 45.0),
            holes: vec![
                rect_ring(26.0, 28.0, 36.0, 44.0),
                circle_ring(30.5, 19.0, 2.0, 16),
            ],
        },
        // BOTTOM: Decoupling + secondary core power array under BGA
        DcIrPolygon {
            layer_index: 5,
            outer: rect_ring(42.0, 14.0, 64.0, 36.0),
            holes: vec![],
        },
    ];

    let mut vias = Vec::new();
    let mut vid = 1usize;
    let mut add_via = |x: f64, y: f64, drill: f64, pad: f64, s: usize, e: usize, ps: &str| {
        vias.push(DcIrVia {
            id: format!("V{vid}"),
            padstack: ps.to_string(),
            x_mm: x,
            y_mm: y,
            drill_mm: drill,
            pad_mm: pad,
            start_layer: s,
            end_layer: e,
            estimated_drill: false,
        });
        vid += 1;
    };

    // VRM Phase A & Phase B via arrays (10 through-vias)
    for row in 0..5 {
        let vy = 11.0 + (row as f64) * 7.0;
        add_via(16.5, vy, 0.30, 0.60, 0, 5, "VIA_TH_12_24");
        add_via(18.5, vy, 0.30, 0.60, 0, 5, "VIA_TH_12_24");
    }

    // Mid-board stitching vias bridging L3 <-> L5 buried span
    for &(vx, vy) in &[(23.0, 25.0), (38.0, 25.0), (29.5, 25.0), (34.0, 25.0)] {
        add_via(vx, vy, 0.25, 0.50, 2, 4, "BURIED_L3_L5");
    }

    // SoC BGA core via matrix (16 through-vias + microvias)
    for r in 0..4 {
        for c in 0..4 {
            let vx = 44.5 + (c as f64) * 5.6;
            let vy = 16.5 + (r as f64) * 5.6;
            add_via(vx, vy, 0.25, 0.52, 0, 5, "VIA_BGA_10_20");
        }
    }

    let mut pins = Vec::new();
    // Phase A VRM L1
    for (i, &(px, py)) in [(8.0, 13.0), (8.0, 17.0)].iter().enumerate() {
        pins.push(DcIrPin {
            refdes: "L_PH1".to_string(),
            pin_number: format!("{}", i + 1),
            comp_value: "0.47uH/15A DrMOS".to_string(),
            package_name: "IND_0606".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 3.2,
            height_mm: 2.8,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "rounded_rect".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }
    // Phase B VRM L2
    for (i, &(px, py)) in [(8.0, 33.0), (8.0, 37.0)].iter().enumerate() {
        pins.push(DcIrPin {
            refdes: "L_PH2".to_string(),
            pin_number: format!("{}", i + 1),
            comp_value: "0.47uH/15A DrMOS".to_string(),
            package_name: "IND_0606".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 3.2,
            height_mm: 2.8,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "rounded_rect".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    // Main SoC U_SOC on TOP (11A)
    let mut p_idx = 1;
    for r in 0..3 {
        for c in 0..3 {
            pins.push(DcIrPin {
                refdes: "U_SOC".to_string(),
                pin_number: format!("K{p_idx}"),
                comp_value: "AI_NPU_SOC".to_string(),
                package_name: "FCBGA1156".to_string(),
                x_mm: 47.0 + (c as f64) * 6.0,
                y_mm: 19.0 + (r as f64) * 6.0,
                width_mm: 1.2,
                height_mm: 1.2,
                start_layer: 0,
                end_layer: 0,
                is_through: false,
                shape: "circle".to_string(),
                rotation_deg: 0.0,
                outline: vec![],
            });
            p_idx += 1;
        }
    }

    // Bottom auxiliary core rail load U_GPU_MEM (4A)
    for (i, &(px, py)) in [(48.0, 21.0), (58.0, 21.0), (48.0, 29.0), (58.0, 29.0)]
        .iter()
        .enumerate()
    {
        pins.push(DcIrPin {
            refdes: "U_CACHE".to_string(),
            pin_number: format!("B{}", i + 1),
            comp_value: "SRAM_CORE_AUX".to_string(),
            package_name: "BGA256".to_string(),
            x_mm: px,
            y_mm: py,
            width_mm: 1.2,
            height_mm: 1.2,
            start_layer: 5,
            end_layer: 5,
            is_through: false,
            shape: "circle".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    let mut components = group_pins_into_components(&pins);
    for c in &mut components {
        match c.refdes.as_str() {
            "L_PH1" | "L_PH2" => {
                c.guessed_role = DcIrTerminalRole::Vrm;
                c.suggested_current_a = 0.0;
            }
            "U_SOC" => {
                c.guessed_role = DcIrTerminalRole::Sink;
                c.suggested_current_a = 11.0;
            }
            "U_CACHE" => {
                c.guessed_role = DcIrTerminalRole::Sink;
                c.suggested_current_a = 4.0;
            }
            _ => {}
        }
    }

    let shape_count = shapes.len();
    let via_count = vias.len();
    let pin_count = pins.len();

    DcIrNetGeometry {
        source_id: "demo:soc_6l_hdi_vcore_15a".to_string(),
        is_demo: true,
        design_name: "DEMO_6L_HDI_VCORE_15A.brd".to_string(),
        design_path: String::new(),
        net_name: "VDD_SOC_0V9".to_string(),
        nominal_voltage_v: 0.9,
        board_bbox_mm: [0.0, 0.0, 72.0, 50.0],
        layers,
        shapes,
        traces: vec![],
        vias,
        pins,
        shape_count,
        trace_count: 0,
        via_count,
        pin_count,
        components,
        notes: vec![
            "6-layer 2oz dual-plane HDI showcase with buried L3-L5 stitching vias and dual-phase DrMOS current sharing.".to_string(),
        ],
        analytical_drop_mv: None,
    }
}

/// Demo 3: Exact Analytical Calibration Strip (20mm x 10mm, 1oz = 0.035mm copper, 5A).
/// Closed-form DC resistance at 20C (sigma = 5.8e7 S/m):
///   R = L / (sigma * W * t) = 0.020 / (5.8e7 * 0.010 * 0.000035) = 0.98522 mOhm
///   V_drop = 5.0 A * 0.98522 mOhm = 4.9261 mV
fn build_analytical_strip_benchmark() -> DcIrNetGeometry {
    let layers = vec![
        DcIrLayerSpec {
            index: 0,
            name: "TOP".to_string(),
            thickness_mm: 0.035,
            z_mm: 0.0175,
            dielectric_below_mm: 1.53,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
        DcIrLayerSpec {
            index: 1,
            name: "BOTTOM".to_string(),
            thickness_mm: 0.035,
            z_mm: 1.5825,
            dielectric_below_mm: 0.0,
            is_plane: false,
            is_negative: false,
            estimated_thickness: false,
        },
    ];

    // Copper strip from x=2..22 (length=20mm), y=5..15 (width=10mm)
    let shapes = vec![DcIrPolygon {
        layer_index: 0,
        outer: rect_ring(2.0, 5.0, 22.0, 15.0),
        holes: vec![],
    }];

    // Full-width edge VRM at x=2.0..2.2 and full-width edge Sink at x=21.8..22.0
    // so current flows in a strictly uniform 1D parallel stream for exact analytical verification.
    let mut pins = Vec::new();
    for i in 0..10 {
        let y = 5.5 + (i as f64) * 1.0;
        pins.push(DcIrPin {
            refdes: "J_SRC".to_string(),
            pin_number: format!("{}", i + 1),
            comp_value: "IDEAL_VRM_EDGE".to_string(),
            package_name: "EDGE_BAR".to_string(),
            x_mm: 2.15,
            y_mm: y,
            width_mm: 0.3,
            height_mm: 1.0,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "rect".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
        pins.push(DcIrPin {
            refdes: "U_LOAD".to_string(),
            pin_number: format!("{}", i + 1),
            comp_value: "IDEAL_SINK_EDGE".to_string(),
            package_name: "EDGE_BAR".to_string(),
            x_mm: 21.85,
            y_mm: y,
            width_mm: 0.3,
            height_mm: 1.0,
            start_layer: 0,
            end_layer: 0,
            is_through: false,
            shape: "rect".to_string(),
            rotation_deg: 0.0,
            outline: vec![],
        });
    }

    let mut components = group_pins_into_components(&pins);
    for c in &mut components {
        if c.refdes == "J_SRC" {
            c.guessed_role = DcIrTerminalRole::Vrm;
            c.suggested_current_a = 0.0;
        } else {
            c.guessed_role = DcIrTerminalRole::Sink;
            c.suggested_current_a = 5.0;
        }
    }

    // Effective center-to-center span between source edge cells and sink edge cells is ~19.7mm -> 4.852 mV
    // Exact 20mm formula reference: 5.0 / (5.8e7 * 0.01 * 3.5e-5) * 0.02 = 4.9261 mV
    let shape_count = shapes.len();
    let pin_count = pins.len();

    DcIrNetGeometry {
        source_id: "demo:analytical_strip_5a".to_string(),
        is_demo: true,
        design_name: "BENCHMARK_20x10mm_1OZ_5A.brd".to_string(),
        design_path: String::new(),
        net_name: "CAL_STRIP_5A".to_string(),
        nominal_voltage_v: 3.3,
        board_bbox_mm: [0.0, 0.0, 24.0, 20.0],
        layers,
        shapes,
        traces: vec![],
        vias: vec![],
        pins,
        shape_count,
        trace_count: 0,
        via_count: 0,
        pin_count,
        components,
        notes: vec![
            "Analytical verification coupon: 20mm x 10mm 1oz copper strip at 5A. Turn off thermal coupling at 20C to verify exact closed-form drop (~4.926 mV).".to_string(),
        ],
        analytical_drop_mv: Some(4.9261),
    }
}
