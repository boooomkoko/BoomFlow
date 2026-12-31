//! Centralized desktop window lifecycle, system tray, single-instance recovery, and exit watchdog.
//!
//! Design goals tailored to BoomFlow's EDA companion workflow:
//! 1. Configurable close behavior (`close_action`: `"ask"` | `"tray"` | `"quit"`, plus always-available system tray icon & menu)
//!    so persistent Allegro/Capture hotkeys stay responsive without cluttering the taskbar.
//! 2. Zero zombie processes & zero "cannot reopen" lockouts:
//!    - On true exit, immediately hide the main window, remove the tray icon, pause/unhook
//!      Windows `WH_KEYBOARD_LL` hooks, and release the single-instance lock *before* WebView2
//!      teardown or `shutdown_all` runs — so relaunching BoomFlow right after closing always works.
//!    - Arm a 2.5s hard-exit watchdog thread so any upstream WebView2 COM/event-loop hang still
//!      terminates cleanly (skipped automatically during OTA `app.restart()`).

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use tauri::{
    menu::{CheckMenuItem, MenuBuilder, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, CloseRequestApi, Emitter, Manager, RunEvent, Window, Wry,
};

use crate::{
    models::{SettingsPatch, SettingsState},
    portable, runtime,
};

pub const TRAY_ID: &str = "boomflow-tray";
pub const CLOSE_CONFIRM_REQUESTED_EVENT: &str = "window://close-confirm-requested";
const TRAY_MENU_SHOW_ID: &str = "boomflow-tray-show";
const TRAY_MENU_HIDE_ID: &str = "boomflow-tray-hide";
const TRAY_MENU_EDGE_HIDE_ID: &str = "boomflow-tray-edge-hide";
const TRAY_MENU_UNDOCK_ID: &str = "boomflow-tray-undock";
const TRAY_MENU_SAFE_MODE_ID: &str = "boomflow-tray-safe-mode";
const TRAY_MENU_QUIT_ID: &str = "boomflow-tray-quit";
const EXIT_WATCHDOG_TIMEOUT: Duration = Duration::from_millis(2_500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum CloseAction {
    Ask = 0,
    Tray = 1,
    Quit = 2,
}

impl CloseAction {
    pub fn from_setting_str(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "tray" => Self::Tray,
            "quit" => Self::Quit,
            _ => Self::Ask,
        }
    }

    fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::Tray,
            2 => Self::Quit,
            _ => Self::Ask,
        }
    }
}

static EXITING: AtomicBool = AtomicBool::new(false);
static FORCE_QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static RESTARTING: AtomicBool = AtomicBool::new(false);
static SINGLE_INSTANCE_RELEASED: AtomicBool = AtomicBool::new(false);
static TRAY_REMOVED: AtomicBool = AtomicBool::new(false);
static WATCHDOG_ARMED: AtomicBool = AtomicBool::new(false);
static CLOSE_ACTION: AtomicU8 = AtomicU8::new(CloseAction::Ask as u8);

struct TrayMenuItems {
    show: MenuItem<Wry>,
    hide: MenuItem<Wry>,
    edge_hide: CheckMenuItem<Wry>,
    undock: MenuItem<Wry>,
    safe_mode: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

#[derive(Default)]
pub struct TrayMenuState {
    items: Mutex<Option<TrayMenuItems>>,
}

impl TrayMenuState {
    pub fn new() -> Self {
        Self::default()
    }
}

pub fn is_exiting() -> bool {
    EXITING.load(Ordering::SeqCst)
}

pub fn current_close_action() -> CloseAction {
    CloseAction::from_u8(CLOSE_ACTION.load(Ordering::SeqCst))
}

pub fn set_close_action(action: CloseAction) {
    CLOSE_ACTION.store(action as u8, Ordering::SeqCst);
}

pub fn sync_from_settings(settings: &SettingsState) {
    set_close_action(CloseAction::from_setting_str(&settings.close_action));
}

fn is_zh_language(lang: &str) -> bool {
    let lower = lang.trim().to_ascii_lowercase();
    lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_")
}

#[cfg(windows)]
fn detect_default_is_zh() -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    // PRIMARYLANGID(langid) == LANG_CHINESE (0x04)
    let lang_id = unsafe { GetUserDefaultUILanguage() };
    (lang_id & 0x03FF) == 0x04
}

#[cfg(not(windows))]
fn detect_default_is_zh() -> bool {
    std::env::var("LANG")
        .map(|val| is_zh_language(&val))
        .unwrap_or(true)
}

fn tray_labels(
    is_zh: bool,
) -> (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
) {
    if is_zh {
        (
            "显示主窗口",
            "隐藏到托盘",
            "贴边自动隐藏",
            "取消贴边",
            "以安全模式重启",
            "退出 BoomFlow",
        )
    } else {
        (
            "Show BoomFlow",
            "Hide to Tray",
            "Edge Auto-Hide",
            "Undock Window",
            "Restart in Safe Mode",
            "Quit BoomFlow",
        )
    }
}

/// Ensures `"main"` exists, is visible, unminimized, and focused.
/// Used on startup, tray activation, and secondary single-instance activation.
pub fn ensure_and_focus_main_window(app: &AppHandle) {
    if is_exiting() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        crate::edge_hide::reveal_and_focus_if_hidden(app);
        let _ = window.set_focus();
        return;
    }

    // Fallback recovery: if the process is alive without a `"main"` window, recreate it from config.
    let webview_data_dir = portable::webview_data_dir();
    if let Some(window_config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|cfg| cfg.label == "main")
        .cloned()
    {
        if let Ok(mut builder) = tauri::WebviewWindowBuilder::from_config(app, &window_config) {
            if let Some(ref data_dir) = webview_data_dir {
                builder = builder.data_directory(data_dir.clone());
            }
            if let Ok(window) = builder.build() {
                crate::commands::init_main_window_chrome(&window);
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
    }
}

pub fn hide_main_window_to_tray(app: &AppHandle) {
    crate::edge_hide::restore_from_hidden_sync(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

pub fn sync_tray_edge_hide_checked(app: &AppHandle, enabled: bool) {
    if let Some(state) = app.try_state::<TrayMenuState>() {
        if let Ok(guard) = state.items.lock() {
            if let Some(ref items) = *guard {
                let _ = items.edge_hide.set_checked(enabled);
            }
        }
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let (show_label, hide_label, edge_hide_label, undock_label, safe_mode_label, quit_label) =
        tray_labels(detect_default_is_zh());
    let initial_edge_hide = crate::settings::read_settings(app).edge_auto_hide;
    let show_item = MenuItem::with_id(app, TRAY_MENU_SHOW_ID, show_label, true, None::<&str>)?;
    let hide_item = MenuItem::with_id(app, TRAY_MENU_HIDE_ID, hide_label, true, None::<&str>)?;
    let sep_edge = PredefinedMenuItem::separator(app)?;
    let edge_hide_item = CheckMenuItem::with_id(
        app,
        TRAY_MENU_EDGE_HIDE_ID,
        edge_hide_label,
        true,
        initial_edge_hide,
        None::<&str>,
    )?;
    let undock_item =
        MenuItem::with_id(app, TRAY_MENU_UNDOCK_ID, undock_label, true, None::<&str>)?;
    let sep_bottom = PredefinedMenuItem::separator(app)?;
    let safe_mode_item =
        MenuItem::with_id(app, TRAY_MENU_SAFE_MODE_ID, safe_mode_label, true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, TRAY_MENU_QUIT_ID, quit_label, true, None::<&str>)?;

    let menu = MenuBuilder::new(app)
        .items(&[
            &show_item,
            &hide_item,
            &sep_edge,
            &edge_hide_item,
            &undock_item,
            &sep_bottom,
            &safe_mode_item,
            &quit_item,
        ])
        .build()?;

    if let Ok(mut guard) = app.state::<TrayMenuState>().items.lock() {
        *guard = Some(TrayMenuItems {
            show: show_item,
            hide: hide_item,
            edge_hide: edge_hide_item,
            undock: undock_item,
            safe_mode: safe_mode_item,
            quit: quit_item,
        });
    }

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("BoomFlow")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            TRAY_MENU_SHOW_ID => ensure_and_focus_main_window(app),
            TRAY_MENU_HIDE_ID => hide_main_window_to_tray(app),
            TRAY_MENU_EDGE_HIDE_ID => {
                let current = crate::settings::read_settings(app).edge_auto_hide;
                let next = !current;
                if let Ok(saved) = crate::settings::save_settings(
                    app,
                    SettingsPatch {
                        edge_auto_hide: Some(next),
                        ..SettingsPatch::default()
                    },
                ) {
                    let _ = app.emit_to("main", crate::edge_hide::SETTINGS_UPDATED_EVENT, saved);
                }
            }
            TRAY_MENU_UNDOCK_ID => {
                crate::edge_hide::undock_window(app);
            }
            TRAY_MENU_SAFE_MODE_ID => {
                if let Ok(exe) = std::env::current_exe() {
                    let _ = std::process::Command::new(exe)
                        .arg(crate::extension_runtime::SAFE_MODE_ARG)
                        .spawn();
                    request_app_quit(app);
                }
            }
            TRAY_MENU_QUIT_ID => request_app_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                ensure_and_focus_main_window(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _ = builder.build(app)?;
    Ok(())
}

pub fn set_tray_language(app: &AppHandle, lang: &str) {
    let (show_label, hide_label, edge_hide_label, undock_label, safe_mode_label, quit_label) =
        tray_labels(is_zh_language(lang));
    if let Ok(guard) = app.state::<TrayMenuState>().items.lock() {
        if let Some(ref items) = *guard {
            let _ = items.show.set_text(show_label);
            let _ = items.hide.set_text(hide_label);
            let _ = items.edge_hide.set_text(edge_hide_label);
            let _ = items.undock.set_text(undock_label);
            let _ = items.safe_mode.set_text(safe_mode_label);
            let _ = items.quit.set_text(quit_label);
        }
    }
}

fn release_single_instance_once(app: &AppHandle) {
    if SINGLE_INSTANCE_RELEASED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        // Unregister the plugin first so Tauri's RunEvent::Exit plugin loop does not double-close
        // the Win32 mutex handle or target HWND after we release them here.
        app.remove_plugin("single-instance");
        tauri_plugin_single_instance::destroy(app);
    }
}

fn remove_tray_once(app: &AppHandle) {
    if TRAY_REMOVED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        let _ = app.remove_tray_by_id(TRAY_ID);
    }
}

fn arm_exit_watchdog() {
    if WATCHDOG_ARMED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        let _ = thread::Builder::new()
            .name("boomflow-exit-watchdog".into())
            .spawn(|| {
                let deadline = Instant::now() + EXIT_WATCHDOG_TIMEOUT;
                while Instant::now() < deadline {
                    if RESTARTING.load(Ordering::SeqCst) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                if RESTARTING.load(Ordering::SeqCst) {
                    return;
                }
                log::warn!(
                    "[lifecycle] exit watchdog fired after {:?}; terminating lingering process",
                    EXIT_WATCHDOG_TIMEOUT
                );
                std::process::exit(0);
            });
    }
}

/// Idempotent pre-exit preparation: hides UI immediately, removes tray icon, unhooks keyboards,
/// releases the single-instance lock so relaunches never stall, and arms the exit watchdog.
pub fn prepare_for_exit(app: &AppHandle, is_restart: bool) {
    EXITING.store(true, Ordering::SeqCst);
    if is_restart {
        RESTARTING.store(true, Ordering::SeqCst);
    }

    hide_main_window_to_tray(app);
    crate::capture_tooltip::signal_shutdown_now(app);
    remove_tray_once(app);
    crate::layer_view::signal_hotkey_shutdown_now();
    crate::capture_hotkey::signal_hotkey_shutdown_now();
    crate::extension_runtime::hotkey::signal_hotkey_shutdown_now();
    release_single_instance_once(app);

    if !is_restart {
        arm_exit_watchdog();
    }
}

/// Unconditionally quits BoomFlow (used by tray "Quit" menu and explicit quit requests),
/// bypassing `close_action`.
pub fn request_app_quit(app: &AppHandle) {
    FORCE_QUIT_REQUESTED.store(true, Ordering::SeqCst);
    prepare_for_exit(app, false);
    app.exit(0);
}

pub fn handle_window_close_requested(window: &Window, api: &CloseRequestApi) {
    if window.label() != "main" {
        return;
    }

    if !FORCE_QUIT_REQUESTED.load(Ordering::SeqCst) && !is_exiting() {
        match current_close_action() {
            CloseAction::Tray => {
                api.prevent_close();
                crate::edge_hide::restore_from_hidden_sync(window.app_handle());
                let _ = window.hide();
                return;
            }
            CloseAction::Ask => {
                api.prevent_close();
                let _ = window.show();
                let _ = window.unminimize();
                crate::edge_hide::reveal_and_focus_if_hidden(window.app_handle());
                let _ = window.set_focus();
                let _ = window
                    .app_handle()
                    .emit_to("main", CLOSE_CONFIRM_REQUESTED_EVENT, ());
                return;
            }
            CloseAction::Quit => {}
        }
    }

    FORCE_QUIT_REQUESTED.store(true, Ordering::SeqCst);
    prepare_for_exit(window.app_handle(), false);
    // Secondary hidden windows (e.g. `capture-hover-card`) can otherwise keep the Tauri event loop
    // alive after `"main"` closes, preventing `RunEvent::Exit` and `shutdown_all` from running.
    window.app_handle().exit(0);
}

pub fn handle_run_event(app_handle: &AppHandle, event: &RunEvent) {
    match event {
        RunEvent::ExitRequested { code, .. } => {
            let is_restart = *code == Some(tauri::RESTART_EXIT_CODE);
            FORCE_QUIT_REQUESTED.store(true, Ordering::SeqCst);
            prepare_for_exit(app_handle, is_restart);
        }
        RunEvent::Exit => {
            prepare_for_exit(app_handle, RESTARTING.load(Ordering::SeqCst));
            app_handle
                .state::<runtime::RuntimeRegistry>()
                .shutdown_all(app_handle);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_labels_match_language_codes() {
        assert_eq!(
            tray_labels(is_zh_language("zh")),
            (
                "显示主窗口",
                "隐藏到托盘",
                "贴边自动隐藏",
                "取消贴边",
                "以安全模式重启",
                "退出 BoomFlow",
            )
        );
        assert_eq!(
            tray_labels(is_zh_language("zh-CN")),
            (
                "显示主窗口",
                "隐藏到托盘",
                "贴边自动隐藏",
                "取消贴边",
                "以安全模式重启",
                "退出 BoomFlow",
            )
        );
        assert_eq!(
            tray_labels(is_zh_language("en")),
            (
                "Show BoomFlow",
                "Hide to Tray",
                "Edge Auto-Hide",
                "Undock Window",
                "Restart in Safe Mode",
                "Quit BoomFlow",
            )
        );
        assert_eq!(
            tray_labels(is_zh_language("en-US")),
            (
                "Show BoomFlow",
                "Hide to Tray",
                "Edge Auto-Hide",
                "Undock Window",
                "Restart in Safe Mode",
                "Quit BoomFlow",
            )
        );
    }

    #[test]
    fn close_action_atomic_flag_tracks_settings() {
        let prev = current_close_action();
        let mut settings = SettingsState::default();
        assert_eq!(settings.close_action, "ask");
        sync_from_settings(&settings);
        assert_eq!(current_close_action(), CloseAction::Ask);

        settings.close_action = "tray".to_string();
        sync_from_settings(&settings);
        assert_eq!(current_close_action(), CloseAction::Tray);

        settings.close_action = "quit".to_string();
        sync_from_settings(&settings);
        assert_eq!(current_close_action(), CloseAction::Quit);

        settings.close_action = "unknown".to_string();
        sync_from_settings(&settings);
        assert_eq!(current_close_action(), CloseAction::Ask);

        set_close_action(prev);
    }
}
