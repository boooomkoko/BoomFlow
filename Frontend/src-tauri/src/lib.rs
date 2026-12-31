mod ai_recognizer;
mod auto_refdes;
mod bridge;
mod bridge_events;
mod bridge_pipe;
mod cadence_runtime;
mod capture_hotkey;
mod capture_tooltip;
mod commands;
mod custom_skill;
mod dc_ir;
mod design_qa;
mod diagnostics;
mod edge_hide;
mod edif;
mod env_shortcut;
mod error;
mod extension_runtime;
mod external_search;
mod footprint;
mod footprint_hub;
mod ibom;
mod install;
mod layer_view;
mod lcsc;
mod lifecycle;
mod models;
mod pdf_mirror;
mod portable;
mod quick_export;
mod resource_update;
mod route_copy;
mod runtime;
mod sch_diff;
mod session_scope;
mod settings;
mod silk;
mod stackup;
mod system;
mod telemetry;
#[cfg(all(test, feature = "ts-export"))]
mod ts_bindings;
mod util;

use tauri::Manager;

pub fn run_footprint_worker_relay(addr: &str, token: &str) {
    lcsc::allegro_builder::run_worker_relay(addr, token);
}

pub fn run_uninstall_cleanup(install_dir: Option<&str>) -> i32 {
    let dir = install_dir
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(std::path::Path::new);
    let summary = install::run_uninstall_cleanup(dir);
    if summary.has_failures() {
        for err in &summary.errors {
            eprintln!("[uninstall-cleanup] {err}");
        }
        1
    } else {
        0
    }
}

pub fn run_cleanup_cadence_runtimes(install_dir: Option<&str>) -> i32 {
    let dir = install_dir
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(std::path::Path::new);
    cadence_runtime::run_cli_cleanup(dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_registry = runtime::RuntimeRegistry::new();
    runtime_registry.register(runtime::AllegroUiGuardModule);
    runtime_registry.register(cadence_runtime::CadenceRuntimeModule);
    runtime_registry.register(runtime::ResourceUpdateModule);
    runtime_registry.register(runtime::FootprintHubModule);
    runtime_registry.register(session_scope::SessionScopeModule);
    runtime_registry.register(bridge_events::BridgeEventHubModule);
    runtime_registry.register(capture_hotkey::CaptureHotkeyModule);
    runtime_registry.register(capture_tooltip::CaptureTooltipModule);
    runtime_registry.register(layer_view::LayerHotkeyModule);
    runtime_registry.register(extension_runtime::ExtensionRuntimeModule);
    runtime_registry.register(edge_hide::EdgeHideModule);

    tauri::Builder::default()
        .register_uri_scheme_protocol("bfplugin", |ctx, req| {
            extension_runtime::webui::handle_tauri_bfplugin_request(ctx.app_handle(), req)
        })
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            lifecycle::ensure_and_focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(runtime_registry)
        .manage(lifecycle::TrayMenuState::new())
        .manage(edge_hide::EdgeHideManager::new())
        .manage(cadence_runtime::CadenceRuntimeState::new())
        .manage(session_scope::SessionScopeManager::new())
        .manage(bridge_events::BridgeEventHub::new())
        .manage(resource_update::ResourceUpdateManager::new(env!(
            "CARGO_PKG_VERSION"
        )))
        .manage(silk::SilkEngineState::new())
        .manage(footprint_hub::FootprintHubState::new())
        .manage(ibom::IbomState::new())
        .manage(sch_diff::SchDiffState::new())
        .manage(design_qa::DesignQaState::new())
        .manage(dc_ir::DcIrState::new())
        .manage(auto_refdes::AutoRefDesState::new())
        .manage(route_copy::RouteCopyState::new())
        .manage(stackup::StackupState::new())
        .manage(capture_hotkey::CaptureHotkeyState::new())
        .manage(capture_tooltip::CaptureTooltipState::new())
        .manage(layer_view::LayerHotkeyState::new())
        .manage(extension_runtime::ExtensionRuntimeState::new())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                lifecycle::handle_window_close_requested(window, api);
            }
            tauri::WindowEvent::Moved(position) => {
                capture_tooltip::handle_window_moved(window, *position);
                edge_hide::handle_window_moved(window);
            }
            tauri::WindowEvent::Focused(focused) => {
                edge_hide::handle_window_focused(window, *focused);
            }
            _ => {}
        })
        .setup(|app| {
            {
                use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
                let mut targets = Vec::new();
                if cfg!(debug_assertions) {
                    targets.push(Target::new(TargetKind::Stdout));
                }
                if let Ok(log_dir) = portable::app_log_dir(app.handle()) {
                    targets.push(Target::new(TargetKind::Folder {
                        path: log_dir,
                        file_name: Some("boomflow".to_string()),
                    }));
                }
                if !targets.is_empty() {
                    if let Err(err) = app.handle().plugin(
                        tauri_plugin_log::Builder::default()
                            .targets(targets)
                            .level(log::LevelFilter::Info)
                            .max_file_size(2 * 1024 * 1024)
                            .rotation_strategy(RotationStrategy::KeepSome(3))
                            .timezone_strategy(TimezoneStrategy::UseLocal)
                            .build(),
                    ) {
                        eprintln!("[log] failed to initialize file logger: {err}");
                    }
                }
            }
            if app
                .state::<resource_update::ResourceUpdateManager>()
                .try_apply_pending_update_on_start(app.handle())
            {
                return Ok(());
            }
            let initial_settings = settings::read_settings(app.handle());
            lifecycle::sync_from_settings(&initial_settings);
            let webview_data_dir = portable::webview_data_dir();
            for window_config in app.config().app.windows.iter() {
                if app.get_webview_window(&window_config.label).is_none() {
                    let mut builder =
                        tauri::WebviewWindowBuilder::from_config(app.handle(), window_config)?;
                    if let Some(ref data_dir) = webview_data_dir {
                        builder = builder.data_directory(data_dir.clone());
                    }
                    let window = builder.build()?;
                    if window_config.label == "main" {
                        commands::init_main_window_chrome(&window);
                    }
                }
            }
            if let Err(err) = lifecycle::setup_tray(app.handle()) {
                log::error!("[lifecycle] failed to initialize system tray: {}", err);
            }
            app.state::<runtime::RuntimeRegistry>()
                .setup_all(&app.handle());
            telemetry::report_startup(&app.handle());
            lifecycle::ensure_and_focus_main_window(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_settings,
            commands::save_settings,
            commands::get_cadence_env,
            commands::switch_cadence_version,
            commands::auto_detect_allegro,
            commands::auto_detect_capture,
            commands::get_system_font_families,
            commands::get_window_state,
            commands::set_always_on_top,
            commands::get_edge_hide_state,
            commands::set_edge_hide_hold,
            commands::reveal_edge_hidden_window,
            commands::undock_edge_hidden_window,
            commands::minimize_window,
            commands::close_window,
            commands::hide_to_tray,
            commands::quit_app,
            commands::set_tray_language,
            commands::set_window_size,
            commands::set_window_zoom,
            commands::set_window_appearance,
            resource_update::get_resource_update_status,
            resource_update::check_for_resource_updates,
            resource_update::download_resource_update,
            resource_update::apply_resource_update,
            commands::save_temp_silk_bmp,
            commands::diagnose,
            diagnostics::export_diagnostic_bundle,
            commands::get_bridge_status,
            commands::set_allegro_bridge_target_port,
            commands::set_capture_active_design,
            commands::get_capture_bridge_status,
            commands::run_install,
            commands::capture_ping,
            commands::get_capture_bom_data,
            commands::annotate_capture_parts,
            commands::inspect_capture_selected_parts,
            capture_hotkey::sync_capture_nc_hotkeys,
            capture_tooltip::get_capture_hover_tooltip_status,
            capture_tooltip::save_capture_hover_tooltip_config,
            capture_tooltip::scan_capture_hover_tooltip_props,
            capture_tooltip::get_capture_hover_card_state,
            capture_tooltip::set_capture_hover_card_interaction,
            capture_tooltip::resize_capture_hover_card,
            capture_tooltip::start_capture_hover_card_drag,
            capture_tooltip::hide_capture_hover_card,
            capture_tooltip::preview_capture_hover_card,
            capture_tooltip::update_capture_hover_part_property,
            commands::capture_reannotate,
            commands::create_capture_offpage,
            commands::inspect_capture_offpage_selection,
            commands::flip_capture_offpage_direction,
            commands::realign_capture_offpage_names,
            commands::audit_capture_offpage,
            commands::apply_capture_offpage_missing,
            commands::select_capture_offpage_by_net,
            commands::get_capture_property_manager_data,
            commands::locate_capture_part,
            commands::update_capture_part_properties,
            commands::delete_capture_part_property,
            commands::batch_apply_capture_property_edits,
            silk::silk_get_fonts,
            silk::silk_get_logos,
            silk::silk_build_text,
            silk::silk_load_image_file,
            silk::silk_load_image_bytes,
            silk::silk_paste_clipboard_image,
            silk::silk_select_logo,
            silk::silk_rebuild_image,
            silk::silk_render_output,
            silk::silk_place_vector,
            silk::silk_undo_last,
            silk::silk_get_allegro_layers,
            commands::auto_via,
            commands::diff_via_keepout_get_context,
            commands::diff_via_keepout_start_pick,
            commands::diff_via_keepout_batch,
            commands::pad_corner_void_get_context,
            commands::pad_corner_void_start_pick,
            commands::pad_corner_void_apply_selected,
            commands::quick_xnet_get_context,
            commands::quick_xnet_start_pick,
            commands::quick_xnet_apply_selected,
            commands::quick_xnet_remove_by_comp,
            commands::quick_xnet_focus,
            commands::quick_xnet_clear_highlight,
            commands::quick_xnet_rename,
            commands::quick_xnet_start_stage_pick,
            commands::quick_xnet_inspect_selected,
            commands::quick_xnet_commit_staged,
            commands::color_preset_get_context,
            commands::color_preset_apply,
            commands::color_preset_restore_backup,
            commands::color_preset_capture_board,
            commands::color_preset_apply_custom,
            commands::lib_path_get_all,
            commands::lib_path_set_var,
            commands::lib_path_add_to_vars,
            commands::lib_path_restore_backup,
            env_shortcut::env_shortcut_load,
            env_shortcut::env_shortcut_save_entry,
            env_shortcut::env_shortcut_toggle_entry,
            env_shortcut::env_shortcut_delete_entry,
            env_shortcut::env_shortcut_sync_all_live,
            env_shortcut::env_shortcut_fix_source_telenv,
            env_shortcut::env_shortcut_apply_template,
            env_shortcut::env_shortcut_undo,
            env_shortcut::env_shortcut_read_raw,
            env_shortcut::env_shortcut_save_raw,
            commands::quick_grids,
            commands::quick_export,
            quick_export::quick_export_get_context,
            quick_export::quick_export_place_fab_drawing,
            quick_export::quick_export_clear_fab_drawing,
            quick_export::quick_export_run,
            quick_export::quick_export_reveal_path,
            quick_export::quick_export_read_log,
            quick_export::quick_export_save_ibom,
            commands::add_dyn_shape,
            commands::get_symbol_list,
            commands::export_symbols,
            commands::get_installed_packages,
            commands::install_package,
            commands::uninstall_package,
            commands::update_package,
            commands::create_footprint,
            commands::create_symbol,
            commands::search_external,
            commands::ai_recognize,
            commands::write_text_file,
            commands::write_binary_file,
            commands::lcsc_fetch_component,
            commands::lcsc_batch_fetch,
            commands::lcsc_fetch_3d_mesh,
            commands::lcsc_generate_cadence_lib,
            commands::lcsc_open_datasheet,
            commands::lcsc_place_in_capture,
            commands::lcsc_get_cadence_env,
            commands::open_local_path,
            custom_skill::custom_skill_list,
            custom_skill::custom_skill_import,
            custom_skill::custom_skill_import_demo,
            custom_skill::custom_skill_delete,
            custom_skill::custom_skill_update_meta,
            custom_skill::custom_skill_read_source,
            custom_skill::custom_skill_preview_static_form,
            custom_skill::custom_skill_launch,
            custom_skill::custom_skill_dispatch_event,
            custom_skill::custom_skill_close_form,
            custom_skill::custom_skill_cleanup_session,
            footprint_hub::footprint_hub_warmup_worker,
            footprint_hub::footprint_hub_shutdown_worker,
            footprint_hub::footprint_hub_detect_dirs,
            footprint_hub::footprint_hub_scan,
            footprint_hub::footprint_hub_clear_cache,
            footprint_hub::footprint_hub_cancel_index,
            footprint_hub::footprint_hub_index_batch,
            footprint_hub::footprint_hub_get_detail,
            footprint_hub::footprint_hub_compile_psm,
            footprint_hub::footprint_hub_batch_normalize,
            footprint_hub::footprint_hub_edit_dra,
            footprint_hub::footprint_hub_read_pad,
            footprint_hub::footprint_hub_save_pad,
            footprint_hub::footprint_hub_open_in_allegro,
            footprint_hub::footprint_hub_reveal_in_explorer,
            footprint_hub::footprint_hub_refresh_in_board,
            ibom::ibom_get_context,
            ibom::ibom_scan_dirs,
            ibom::ibom_export_bridged,
            ibom::ibom_export_file,
            ibom::ibom_locate_in_allegro,
            ibom::ibom_clear_cache,
            ibom::ibom_reveal_in_explorer,
            sch_diff::sch_diff_scan_dirs,
            sch_diff::sch_diff_load_design,
            sch_diff::sch_diff_compare,
            sch_diff::sch_diff_clear_cache,
            commands::design_qa_get_context,
            commands::design_qa_run,
            commands::design_qa_cancel,
            commands::design_qa_focus_item,
            commands::design_qa_restore_view,
            commands::design_qa_toggle_refdes_links,
            commands::design_qa_clear_overlay,
            commands::design_qa_fix_dangling,
            commands::design_qa_load_waivers,
            commands::design_qa_save_waivers,
            commands::design_qa_export_report,
            commands::auto_refdes_scan,
            commands::auto_refdes_solve,
            commands::auto_refdes_pick,
            commands::auto_refdes_run,
            commands::auto_refdes_run_font_only,
            commands::auto_refdes_apply,
            commands::auto_refdes_apply_font_only,
            commands::auto_refdes_upsert_text_block,
            commands::auto_refdes_compact_text_blocks,
            commands::auto_refdes_undo,
            commands::auto_refdes_focus,
            commands::auto_refdes_toggle_links,
            commands::auto_refdes_sync_view,
            commands::auto_refdes_clear_overlay,
            commands::auto_refdes_dljl_change_layer,
            commands::auto_refdes_dljl_auto_place,
            commands::auto_refdes_dljl_locate_place,
            commands::auto_refdes_dljl_update_unplaced,
            commands::auto_refdes_dljl_open_text_setup,
            commands::auto_refdes_dljl_exit,
            layer_view::layer_view_get_context,
            layer_view::layer_view_toggle_layers,
            layer_view::layer_view_apply_film,
            layer_view::layer_view_execute_action,
            layer_view::layer_view_capture_snapshot,
            layer_view::layer_view_apply_snapshot,
            layer_view::layer_view_quick_setup_artwork,
            layer_view::layer_view_sync_hotkeys,
            commands::route_copy_get_sessions,
            commands::route_copy_extract,
            commands::route_copy_preview,
            commands::route_copy_commit,
            commands::route_copy_undo,
            commands::route_copy_focus_bbox,
            commands::stackup_get_presets,
            commands::stackup_save_custom_template,
            commands::stackup_delete_custom_template,
            commands::stackup_get_board_context,
            commands::stackup_import_file,
            commands::stackup_import_text,
            commands::stackup_solve_matrix,
            commands::stackup_solve_single,
            commands::stackup_apply_to_allegro,
            commands::stackup_undo_last,
            commands::stackup_export_profile,
            commands::dc_ir_list_demos,
            commands::dc_ir_load_demo,
            commands::dc_ir_get_board_context,
            commands::dc_ir_extract_net,
            commands::dc_ir_solve,
            commands::dc_ir_focus_point,
            commands::dc_ir_clear_highlight,
            extension_runtime::commands::plugin_get_runtime_overview,
            extension_runtime::commands::plugin_set_safe_mode,
            extension_runtime::commands::plugin_restart_in_safe_mode,
            extension_runtime::commands::plugin_inspect_local_bfpkg,
            extension_runtime::commands::plugin_install_local_bfpkg,
            extension_runtime::commands::plugin_enable,
            extension_runtime::commands::plugin_disable,
            extension_runtime::commands::plugin_set_mcp_exposure,
            extension_runtime::commands::plugin_uninstall,
            extension_runtime::commands::plugin_invoke_command,
            extension_runtime::commands::plugin_reconcile_operation,
            extension_runtime::commands::plugin_apply_revocations,
            extension_runtime::commands::plugin_discover_v2_bridges,
            extension_runtime::commands::plugin_marketplace_list,
            extension_runtime::commands::plugin_marketplace_refresh,
            extension_runtime::commands::plugin_marketplace_install,
            extension_runtime::commands::plugin_marketplace_add_source,
            extension_runtime::commands::plugin_marketplace_remove_source,
            extension_runtime::commands::plugin_marketplace_set_source_enabled,
            extension_runtime::commands::plugin_assets_list,
            extension_runtime::commands::plugin_assets_check_uninstall_refs,
            extension_runtime::commands::plugin_read_form_spec,
            extension_runtime::commands::plugin_plan_command,
            extension_runtime::commands::plugin_apply_plan,
            extension_runtime::commands::plugin_discard_plan,
            extension_runtime::commands::plugin_start_pick,
            extension_runtime::commands::plugin_cancel_pick,
            extension_runtime::commands::plugin_list_hooks,
            extension_runtime::commands::plugin_trigger_hooks,
            extension_runtime::commands::plugin_mcp_status,
            extension_runtime::commands::plugin_mcp_configure,
            extension_runtime::commands::plugin_mcp_rotate_token,
            extension_runtime::commands::plugin_mcp_list_tools,
            extension_runtime::commands::plugin_export_draft,
            extension_runtime::commands::plugin_webui_mount,
            extension_runtime::commands::plugin_webui_unmount,
            extension_runtime::commands::plugin_webui_rpc,
            extension_runtime::commands::plugin_get_logs,
            extension_runtime::commands::plugin_highlight_items,
            extension_runtime::commands::plugin_cancel_command,
            extension_runtime::commands::plugin_webui_read_picked_files,
            extension_runtime::commands::plugin_webui_save_dialog_file,
            extension_runtime::commands::plugin_install_dev_dir,
            extension_runtime::commands::plugin_reload_dev_dir
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app_handle, event| {
            lifecycle::handle_run_event(app_handle, &event);
        });
}
