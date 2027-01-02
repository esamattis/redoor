//! Redoor as a desktop app: runs the ordinary `redoor` binary as a sidecar and shows its web UI
//! in the system webview. See `plans/desktop-app.md`.

mod downloads;
mod environment;
mod error_page;
mod log;
mod login_guard;
mod menu;
mod navigation;
mod opener;
mod protocol;
mod quit;
mod restart;
mod shell;
mod sidecar;

use std::path::PathBuf;

use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tokio::signal::unix::{SignalKind, signal};

use crate::{
    log::log,
    shell::Shell,
    sidecar::{Launch, Sidecar},
};

/// Starts the app and blocks until it quits.
fn main() {
    tauri::Builder::default()
        // First, so that a second start ends before it runs a second server.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            shell::show(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol(navigation::SHELL_SCHEME, |context, request| {
            let failure = context.app_handle().state::<Shell>().failure();
            error_page::respond(request.uri().path(), failure.as_ref())
        })
        .menu(menu::build)
        .on_menu_event(|app, event| menu::on_event(app, &event))
        .setup(|app| {
            app.manage(Shell::new(Sidecar::start(launch()?)));
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(shell::follow_sidecar(handle.clone()));
            tauri::async_runtime::spawn(quit_on_signal(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app starts")
        .run(on_event);
}

/// How the server is started. Tauri puts sidecars next to the app's own executable.
fn launch() -> std::io::Result<Launch> {
    let program: PathBuf = std::env::current_exe()?.with_file_name("redoor-sidecar");
    Ok(Launch {
        program,
        arguments: vec![
            "--app-name".into(),
            environment::app_name(),
            "server".into(),
            "--desktop".into(),
        ],
        environment: environment::for_children(),
    })
}

/// Stops everything in order when the session manager, a terminal or a test ends the app.
/// Without this the closed stdin would still stop the server, only without waiting for it.
async fn quit_on_signal(app: AppHandle) {
    let signals = (
        signal(SignalKind::terminate()),
        signal(SignalKind::interrupt()),
        signal(SignalKind::hangup()),
    );
    let (Ok(mut terminate), Ok(mut interrupt), Ok(mut hangup)) = signals else {
        log!("Signals are not handled");
        return;
    };
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
        _ = hangup.recv() => {}
    }
    quit::quit_now(&app).await;
}

/// Reacts to windows closing and the app ending.
fn on_event(app: &AppHandle, event: RunEvent) {
    match event {
        RunEvent::WindowEvent { label, event, .. } => match event {
            WindowEvent::CloseRequested { api, .. } if keep_last_window(app, &label) => {
                api.prevent_close();
            }
            WindowEvent::Focused(true) => app.state::<Shell>().focused(&label),
            WindowEvent::Destroyed => app.state::<Shell>().closed(&label),
            _ => {}
        },
        // No code means that the last window is gone, which alone does not stop the server.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            if cfg!(target_os = "linux") {
                quit::request(app);
            }
        }
        // Also the only notice when macOS ends the app from the Dock or at logout.
        RunEvent::Exit => {
            let sidecar = app.state::<Shell>().sidecar.clone();
            tauri::async_runtime::block_on(sidecar.shutdown());
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => shell::show(app),
        _ => {}
    }
}

/// Handles closing the last window, counting hidden ones so that they do not pile up: macOS apps stay in the Dock, elsewhere it means quitting.
/// Returns `false` for other windows, which just close.
fn keep_last_window(app: &AppHandle, label: &str) -> bool {
    if app.state::<Shell>().quit.is_quitting() {
        return true;
    }
    let others = app
        .webview_windows()
        .into_keys()
        .any(|other| other != label);
    if others {
        return false;
    }
    if cfg!(target_os = "macos") {
        if let Some(window) = app.get_webview_window(label)
            && let Err(error) = window.hide()
        {
            log!("The window was not hidden: {error}");
        }
    } else {
        // The window stays until the user agrees.
        quit::request(app);
    }
    true
}
