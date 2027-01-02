//! Saves downloads to the Downloads directory without asking and without replacing files.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::{log::log, shell::Shell};

/// Downloads in progress.
#[derive(Default)]
pub struct Downloads {
    /// Target files with the URL they come from. A target is reserved until its download ends,
    /// because the file may not exist yet when another download wants the same name.
    active: Mutex<HashMap<PathBuf, String>>,
}

impl Downloads {
    /// Number of running downloads, which quitting would cut off.
    pub fn count(&self) -> usize {
        self.active.lock().expect("no panic while locked").len()
    }

    /// Picks and reserves a free file in `directory` for a download of `url`.
    fn reserve(&self, directory: &Path, suggested: &str, url: String) -> PathBuf {
        let mut active = self.active.lock().expect("no panic while locked");
        let target = free_path(directory, suggested, |path| {
            active.contains_key(path) || path.symlink_metadata().is_ok()
        });
        active.insert(target.clone(), url);
        target
    }

    /// Ends the reservation of a download. macOS does not tell the file, so there it is found by
    /// its URL; equal URLs are interchangeable.
    fn release(&self, url: &str, target: Option<&Path>) -> Option<PathBuf> {
        let mut active = self.active.lock().expect("no panic while locked");
        let target = match target {
            Some(target) => target.to_owned(),
            None => active
                .iter()
                .find(|(_, active_url)| *active_url == url)?
                .0
                .clone(),
        };
        active.remove(&target).map(|_| target)
    }
}

/// Chooses the target of a new download. `None` means there is nowhere to save it.
fn begin(app: &AppHandle, suggested: &str, url: String) -> Option<PathBuf> {
    // Without a configured user directory, as on minimal Linux desktops, use the usual name.
    let directory = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir().map(|home| home.join("Downloads")))
        .ok()?;
    // The webview needs the answer before it returns to its event loop, so this cannot be async.
    if let Err(error) = std::fs::create_dir_all(&directory) {
        report_failure(app, suggested, &error.to_string());
        return None;
    }
    Some(
        app.state::<Shell>()
            .downloads
            .reserve(&directory, suggested, url),
    )
}

/// Ends a download and tells the user when it did not work; the page cannot know.
fn finish(app: &AppHandle, url: &str, target: Option<&Path>, error: Option<&str>) {
    let Some(target) = app.state::<Shell>().downloads.release(url, target) else {
        return;
    };
    match error {
        None => log!("Downloaded {}", target.display()),
        Some(error) => {
            let name = target.file_name().unwrap_or_default().to_string_lossy();
            report_failure(app, &name, error);
        }
    }
}

/// Shows a failed download.
fn report_failure(app: &AppHandle, name: &str, error: &str) {
    log!("Downloading {name} failed: {error}");
    app.dialog()
        .message(format!(
            "{name} could not be downloaded.

{error}"
        ))
        .title("Download failed")
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

/// First name in `directory` that is not taken: `name.ext`, `name (1).ext` and so on.
fn free_path(directory: &Path, suggested: &str, is_taken: impl Fn(&Path) -> bool) -> PathBuf {
    let name = safe_file_name(suggested);
    let (stem, extension) = split_extension(&name);
    let mut candidate = directory.join(&name);
    let mut number = 1;
    while is_taken(&candidate) {
        candidate = directory.join(format!("{stem} ({number}){extension}"));
        number += 1;
    }
    candidate
}

/// Keeps a suggested name inside the Downloads directory.
fn safe_file_name(suggested: &str) -> String {
    let name: String = suggested
        .chars()
        .map(|character| match character {
            '/' | '\\' => '_',
            character if character.is_control() => '_',
            character => character,
        })
        .collect();
    match name.trim() {
        "" | "." | ".." => "download".into(),
        name => name.into(),
    }
}

/// Splits before the extension, treating archives such as `.tar.gz` as one.
fn split_extension(name: &str) -> (&str, &str) {
    let Some(last) = name.rfind('.').filter(|last| *last > 0) else {
        return (name, "");
    };
    let start = name[..last]
        .strip_suffix(".tar")
        .filter(|stem| !stem.is_empty())
        .map_or(last, str::len);
    name.split_at(start)
}

/// Stops the web engine wrapper from deciding about downloads. It always registers a handler, whose
/// default saves to the current directory, and the first handler wins.
#[cfg(target_os = "linux")]
fn disconnect_default_handler(context: &webkit2gtk::WebContext) {
    use webkit2gtk::glib::{gobject_ffi, prelude::*, translate::IntoGlib};

    let object: *mut gobject_ffi::GObject =
        context.upcast_ref::<webkit2gtk::glib::Object>().as_ptr();
    // SAFETY: `object` is alive for the calls, as `context` borrows it. The name is a signal of
    // its class and matching by signal alone ignores the null pointers.
    unsafe {
        let signal =
            gobject_ffi::g_signal_lookup(c"download-started".as_ptr(), context.type_().into_glib());
        // One by one: GLib before 2.78 does nothing when asked to disconnect all handlers by
        // signal alone, and then downloads would go to the current directory.
        loop {
            let handler = gobject_ffi::g_signal_handler_find(
                object,
                gobject_ffi::G_SIGNAL_MATCH_ID,
                signal,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            if handler == 0 {
                break;
            }
            gobject_ffi::g_signal_handler_disconnect(object, handler);
        }
    }
}

/// Handles the downloads of all windows. WebKitGTK reports them per web context, which all
/// windows share, and Tauri ties its own handler to the first window: after that one closes,
/// every download would be refused.
#[cfg(target_os = "linux")]
pub fn attach(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::{DownloadExt, URIRequestExt, WebContextExt, WebViewExt};

    /// URL of the download, which also identifies it on macOS.
    fn url_of(download: &webkit2gtk::Download) -> String {
        download
            .request()
            .and_then(|request| request.uri())
            .map(|url| url.to_string())
            .unwrap_or_default()
    }

    let app = window.app_handle().clone();
    window.with_webview(move |webview| {
        let Some(context) = webview.inner().context() else {
            log!("Downloads are not available: the webview has no context");
            return;
        };
        disconnect_default_handler(&context);
        context.connect_download_started(move |_, download| {
            let error = std::rc::Rc::new(std::cell::RefCell::new(None));
            download.connect_decide_destination({
                let app = app.clone();
                move |download, suggested| {
                    match begin(&app, suggested, url_of(download)) {
                        Some(target) => download.set_destination(&target.to_string_lossy()),
                        None => download.cancel(),
                    }
                    true
                }
            });
            download.connect_failed({
                let error = error.clone();
                move |_, reason| {
                    error.replace(Some(reason.to_string()));
                }
            });
            // Always follows, also after a failure.
            download.connect_finished({
                let app = app.clone();
                move |download| {
                    let target = download.destination().map(PathBuf::from);
                    finish(
                        &app,
                        &url_of(download),
                        target.as_deref(),
                        error.borrow().as_deref(),
                    );
                }
            });
        });
    })
}

/// Handles the downloads of one window; WKWebView reports them per webview.
#[cfg(target_os = "macos")]
pub fn on_event(webview: tauri::Webview, event: tauri::webview::DownloadEvent<'_>) -> bool {
    use tauri::webview::DownloadEvent;

    let app = webview.app_handle();
    match event {
        DownloadEvent::Requested { url, destination } => {
            let suggested = destination
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let Some(target) = begin(app, &suggested, url.into()) else {
                return false;
            };
            *destination = target;
        }
        DownloadEvent::Finished { url, success, .. } => {
            let error = (!success).then_some("The transfer was interrupted.");
            finish(app, url.as_str(), None, error);
        }
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_free_names() {
        let taken = [
            "a.txt",
            "a (1).txt",
            "b.tar.gz",
            ".env",
            "README",
            "v1.2 notes.pdf",
        ]
        .map(|name| Path::new("/d").join(name));
        let free = |name: &str| {
            let path = free_path(Path::new("/d"), name, |path| {
                taken.iter().any(|taken| taken == path)
            });
            path.to_str().unwrap().to_owned()
        };
        // A new file keeps its name.
        assert_eq!(free("new.txt"), "/d/new.txt");
        // Nothing the user already has may be replaced, and the type must survive.
        assert_eq!(free("a.txt"), "/d/a (2).txt");
        assert_eq!(free("b.tar.gz"), "/d/b (1).tar.gz");
        assert_eq!(free(".env"), "/d/.env (1)");
        assert_eq!(free("README"), "/d/README (1)");
        assert_eq!(free("v1.2 notes.pdf"), "/d/v1.2 notes (1).pdf");
    }

    #[test]
    fn names_cannot_leave_the_directory() {
        // The name comes from the server's response, which may name a file of another device.
        assert_eq!(safe_file_name("../../.bashrc"), ".._.._.bashrc");
        assert_eq!(safe_file_name(".."), "download");
        assert_eq!(safe_file_name(" \n"), "_");
        assert_eq!(safe_file_name(""), "download");
    }

    #[test]
    fn simultaneous_downloads_get_different_files() {
        let downloads = Downloads::default();
        let directory = Path::new("/nonexistent-downloads");
        let first = downloads.reserve(directory, "a.txt", "http://x/1".into());
        let second = downloads.reserve(directory, "a.txt", "http://x/2".into());
        // Neither file exists yet, so only the reservation keeps them apart.
        assert_ne!(first, second);
        // Without a path, as on macOS, the URL has to lead to the right one.
        assert_eq!(downloads.release("http://x/2", None), Some(second));
        assert_eq!(downloads.release("http://x/1", Some(&first)), Some(first));
        // Both are over, so quitting does not warn.
        assert_eq!(downloads.count(), 0);
    }
}
