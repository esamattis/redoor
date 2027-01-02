//! The application menu.
//!
//! On Linux the window takes menu shortcuts before the page sees them. The editor and terminal
//! need the plain Ctrl combinations, so there the menu uses only Ctrl+Shift ones and zoom, and
//! the edit commands have no shortcut of their own. On macOS the page comes first.

use tauri::{
    AppHandle, Manager, WebviewWindow, Wry,
    menu::{
        AboutMetadata, IsMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu,
        WINDOW_SUBMENU_ID,
    },
};

use crate::{log::log, quit, shell, shell::Shell};

/// Result of building one item of any kind.
type Item = tauri::Result<Box<dyn IsMenuItem<Wry>>>;

/// A command with its shortcut for macOS and for Linux; empty means none.
fn command(app: &AppHandle, id: &str, text: &str, mac: &str, linux: &str) -> Item {
    let shortcut = if cfg!(target_os = "macos") {
        mac
    } else {
        linux
    };
    let shortcut = (!shortcut.is_empty()).then_some(shortcut);
    Ok(Box::new(MenuItem::with_id(app, id, text, true, shortcut)?))
}

/// Boxes an item that the platform implements.
fn predefined(item: tauri::Result<PredefinedMenuItem<Wry>>) -> Item {
    Ok(Box::new(item?))
}

/// Collects the items of a submenu.
fn submenu(app: &AppHandle, text: &str, items: Vec<Item>) -> tauri::Result<Submenu<Wry>> {
    let items = items.into_iter().collect::<tauri::Result<Vec<_>>>()?;
    let references: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(AsRef::as_ref).collect();
    if text == "Window" {
        // macOS adds the list of open windows to the menu with this name.
        return Submenu::with_id_and_items(app, WINDOW_SUBMENU_ID, text, true, &references);
    }
    Submenu::with_items(app, text, true, &references)
}

/// Builds the menu of the app, which Linux shows in every window.
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let separator = || predefined(PredefinedMenuItem::separator(app));
    let about = AboutMetadata {
        name: Some("Redoor".into()),
        version: Some(app.package_info().version.to_string()),
        license: Some("AGPL-3.0".into()),
        website: Some("https://github.com/esamattis/redoor".into()),
        ..AboutMetadata::default()
    };
    let mut app_items = vec![
        predefined(PredefinedMenuItem::about(app, None, Some(about))),
        separator(),
    ];
    if cfg!(target_os = "macos") {
        app_items.extend([
            predefined(PredefinedMenuItem::services(app, None)),
            separator(),
            predefined(PredefinedMenuItem::hide(app, None)),
            predefined(PredefinedMenuItem::hide_others(app, None)),
            predefined(PredefinedMenuItem::show_all(app, None)),
            separator(),
        ]);
    }
    // The predefined item would end the app without asking about unsaved work.
    app_items.push(command(app, "quit", "Quit Redoor", "Cmd+Q", "Ctrl+Shift+Q"));

    let undo_items = if cfg!(target_os = "macos") {
        [
            predefined(PredefinedMenuItem::undo(app, None)),
            predefined(PredefinedMenuItem::redo(app, None)),
        ]
    } else {
        // The predefined ones would take Ctrl+Z away from the terminal.
        [
            command(app, "undo", "Undo", "", ""),
            command(app, "redo", "Redo", "", ""),
        ]
    };
    let mut edit_items = Vec::from(undo_items);
    edit_items.extend([
        separator(),
        predefined(PredefinedMenuItem::cut(app, None)),
        predefined(PredefinedMenuItem::copy(app, None)),
        predefined(PredefinedMenuItem::paste(app, None)),
        predefined(PredefinedMenuItem::select_all(app, None)),
    ]);

    let mut view_items = vec![
        command(app, "reload", "Reload", "Cmd+R", "Ctrl+Shift+R"),
        command(app, "back", "Back", "Cmd+[", ""),
        command(app, "forward", "Forward", "Cmd+]", ""),
        separator(),
        command(app, "zoom-in", "Zoom In", "Cmd+=", "Ctrl+="),
        command(app, "zoom-out", "Zoom Out", "Cmd+-", "Ctrl+-"),
        command(app, "zoom-reset", "Actual Size", "Cmd+0", "Ctrl+0"),
    ];
    let window_items = if cfg!(target_os = "macos") {
        view_items.extend([
            separator(),
            predefined(PredefinedMenuItem::fullscreen(app, None)),
        ]);
        vec![
            predefined(PredefinedMenuItem::minimize(app, None)),
            predefined(PredefinedMenuItem::maximize(app, None)),
            separator(),
            predefined(PredefinedMenuItem::bring_all_to_front(app, None)),
        ]
    } else {
        vec![
            command(app, "minimize", "Minimize", "", ""),
            command(app, "maximize", "Maximize", "", ""),
        ]
    };
    let file_items = vec![
        command(app, "new-window", "New Window", "Cmd+N", "Ctrl+Shift+N"),
        command(app, "close", "Close Window", "Cmd+W", "Ctrl+Shift+W"),
    ];
    Menu::with_items(
        app,
        &[
            &submenu(app, "Redoor", app_items)?,
            &submenu(app, "File", file_items)?,
            &submenu(app, "Edit", edit_items)?,
            &submenu(app, "View", view_items)?,
            &submenu(app, "Window", window_items)?,
        ],
    )
}

/// Runs a menu command.
pub fn on_event(app: &AppHandle, event: &MenuEvent) {
    match event.id().as_ref() {
        "quit" => quit::request(app),
        "new-window" => shell::open_new_window(app),
        id => {
            if let Some(window) = shell::current_window(app)
                && let Err(error) = run_in_window(&window, id)
            {
                log!("The menu command {id} failed: {error}");
            }
        }
    }
}

/// Runs a command that belongs to one window.
fn run_in_window(window: &WebviewWindow, id: &str) -> tauri::Result<()> {
    let zoom = |change: fn(f64) -> f64| {
        window.set_zoom(window.state::<Shell>().change_zoom(window.label(), change))
    };
    match id {
        "close" => window.close(),
        "reload" => window.reload(),
        "back" => window.eval("history.back()"),
        "forward" => window.eval("history.forward()"),
        "zoom-in" => zoom(|factor| factor + 0.1),
        "zoom-out" => zoom(|factor| factor - 0.1),
        "zoom-reset" => zoom(|_| 1.0),
        "minimize" => window.minimize(),
        "maximize" if window.is_maximized()? => window.unmaximize(),
        "maximize" => window.maximize(),
        #[cfg(target_os = "linux")]
        "undo" | "redo" => {
            let editing_command = if id == "undo" { "Undo" } else { "Redo" };
            window.with_webview(move |webview| {
                use webkit2gtk::WebViewExt;
                webview.inner().execute_editing_command(editing_command);
            })
        }
        _ => Ok(()),
    }
}
