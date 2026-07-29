mod commands;
mod state;

use state::AppState;
use tauri::Manager;

pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,cable_core=debug,cable_talk=debug".into()),
        )
        .init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(AppState::new())
        .invoke_handler(tauri::generate_handler![
            commands::get_identity,
            commands::host_session,
            commands::stop_host,
            commands::list_discovered_peers,
            commands::start_discovery,
            commands::get_pairing_code,
            commands::rotate_pairing_code,
            commands::get_local_addresses,
            commands::classify_link_hint,
            commands::get_clock_snapshot,
            commands::apply_clock_pong,
        ])
        .setup(|app| {
            let state = app.state::<AppState>();
            state.bootstrap_discovery();
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running CABLE TALK");
}
