// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("--bfh-worker-relay") => {
            if let (Some(addr), Some(token)) = (args.next(), args.next()) {
                boomflow_desktop_lib::run_footprint_worker_relay(&addr, &token);
                return;
            }
        }
        Some("--uninstall-cleanup") => {
            let install_dir = args.next();
            boomflow_desktop_lib::run_uninstall_cleanup(install_dir.as_deref());
            return;
        }
        _ => {}
    }
    boomflow_desktop_lib::run();
}
