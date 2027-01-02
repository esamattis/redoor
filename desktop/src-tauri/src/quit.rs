//! Quitting: asks when work would be lost, then stops the server with everything it runs.

use std::{
    sync::atomic::{AtomicU8, Ordering},
    time::Duration,
};

use serde::Deserialize;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::{sync::oneshot, time::timeout};

use crate::{log::log, shell, shell::Shell};

/// A page that does not answer by then is stuck and must not keep the app open.
const PAGE_LIMIT: Duration = Duration::from_secs(2);

/// Always returns an object, also on the error page and when the page throws.
const BLOCKERS_SCRIPT: &str =
    "(() => { try { return window.__redoorQuitBlockers?.() ?? {}; } catch { return {}; } })()";

/// What quitting would end, as counted by the pages.
#[derive(Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Blockers {
    /// Files with changes that were not saved.
    unsaved_files: usize,
    /// Uploads and copies in progress. The shell adds its downloads, which pages leave out.
    transfers: usize,
    /// Busy terminals of the whole server, so every page reports the same ones.
    terminals: usize,
}

impl Blockers {
    /// Reads a page's answer; anything unexpected counts as nothing to lose, so that a broken
    /// page cannot block quitting.
    fn parse(answer: &str) -> Self {
        serde_json::from_str(answer).unwrap_or_default()
    }

    /// Combines the answers of two windows. Much of it concerns the whole server and is reported
    /// by every page, so adding up would count it several times.
    fn merge(self, other: Self) -> Self {
        Self {
            unsaved_files: self.unsaved_files.max(other.unsaved_files),
            transfers: self.transfers.max(other.transfers),
            terminals: self.terminals.max(other.terminals),
        }
    }

    /// Text of the question, or `None` when nothing would be lost.
    fn question(&self) -> Option<String> {
        let parts: Vec<String> = [
            (
                self.unsaved_files,
                "file with unsaved changes",
                "files with unsaved changes",
            ),
            (self.transfers, "running transfer", "running transfers"),
            (
                self.terminals,
                "terminal with a running command",
                "terminals with a running command",
            ),
        ]
        .into_iter()
        .filter(|(count, ..)| *count > 0)
        .map(|(count, one, many)| format!("{count} {}", if count == 1 { one } else { many }))
        .collect();
        (!parts.is_empty()).then(|| format!("Quitting closes {}.", parts.join(", ")))
    }
}

/// Nothing is quitting.
const IDLE: u8 = 0;
/// The pages or the user are being asked.
const ASKING: u8 = 1;
/// The decision is made; nothing may open or ask any more.
const QUITTING: u8 = 2;

/// Keeps repeated quit requests from asking twice.
#[derive(Default)]
pub struct QuitState(AtomicU8);

impl QuitState {
    /// Whether the app is already ending.
    pub fn is_quitting(&self) -> bool {
        self.0.load(Ordering::Acquire) == QUITTING
    }

    /// Starts asking, unless that or quitting already goes on.
    fn start_asking(&self) -> bool {
        self.0
            .compare_exchange(IDLE, ASKING, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// The user cancelled, unless a signal decided meanwhile.
    fn cancel(&self) {
        let _ = self
            .0
            .compare_exchange(ASKING, IDLE, Ordering::AcqRel, Ordering::Acquire);
    }

    /// Decides to quit; `false` when that had already happened.
    fn start_quitting(&self) -> bool {
        self.0.swap(QUITTING, Ordering::AcqRel) != QUITTING
    }
}

/// Quits after asking the user when something would be lost.
pub fn request(app: &AppHandle) {
    if !app.state::<Shell>().quit.start_asking() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if confirm(&app).await {
            quit_now(&app).await;
        } else {
            app.state::<Shell>().quit.cancel();
        }
    });
}

/// Quits without asking, for signals and a session that ends.
pub async fn quit_now(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if !shell.quit.start_quitting() {
        return;
    }
    shell::unload_pages(app).await;
    shell.sidecar.shutdown().await;
    app.exit(0);
}

/// Asks the pages and then, if needed, the user.
async fn confirm(app: &AppHandle) -> bool {
    let answers: Vec<_> = app.webview_windows().values().map(ask_page).collect();
    let mut blockers = Blockers::default();
    // All pages were asked at once, so several stuck ones share the limit.
    let _ = timeout(PAGE_LIMIT, async {
        for answer in answers {
            if let Ok(answer) = answer.await {
                blockers = std::mem::take(&mut blockers).merge(Blockers::parse(&answer));
            }
        }
    })
    .await;
    blockers.transfers += app.state::<Shell>().downloads.count();
    let Some(question) = blockers.question() else {
        return true;
    };
    shell::show(app);
    let (sender, confirmed) = oneshot::channel();
    let mut dialog = app
        .dialog()
        .message(question)
        .title("Quit Redoor?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Quit".into(),
            "Cancel".into(),
        ));
    if let Some(window) = shell::current_window(app) {
        dialog = dialog.parent(&window);
    }
    dialog.show(move |confirmed| {
        let _ = sender.send(confirmed);
    });
    confirmed.await.unwrap_or(false)
}

/// Runs the check in a page. The receiver fails when the page cannot run scripts.
fn ask_page(window: &WebviewWindow) -> oneshot::Receiver<String> {
    let (sender, answer) = oneshot::channel();
    // The callback type allows repeated calls, but only the first answer counts.
    let sender = std::sync::Mutex::new(Some(sender));
    let asked = window.eval_with_callback(BLOCKERS_SCRIPT, move |answer| {
        if let Some(sender) = sender.lock().ok().and_then(|mut sender| sender.take()) {
            let _ = sender.send(answer);
        }
    });
    if let Err(error) = asked {
        log!("The page was not asked about quitting: {error}");
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_only_when_something_would_be_lost() {
        // Nothing open and pages without the function quit without a question.
        for answer in ["{}", "", "null", "[]", "\"text\"", "{\"unsavedFiles\":-1}"] {
            assert_eq!(Blockers::parse(answer).question(), None, "{answer}");
        }
        let one = Blockers::parse(r#"{"unsavedFiles":1,"transfers":0,"terminals":2,"x":1}"#);
        // The user should see what it is about.
        assert_eq!(
            one.question().unwrap(),
            "Quitting closes 1 file with unsaved changes, 2 terminals with a running command."
        );
        let both = one.merge(Blockers::parse(
            r#"{"unsavedFiles":1,"transfers":1,"terminals":2}"#,
        ));
        // Both windows report the same things, so they must not be doubled.
        assert_eq!(
            both.question().unwrap(),
            "Quitting closes 1 file with unsaved changes, 1 running transfer, 2 terminals with a running command."
        );
    }

    #[test]
    fn a_signal_overrides_an_open_question() {
        let state = QuitState::default();
        assert!(state.start_asking());
        // A second Ctrl+Q must not open a second dialog.
        assert!(!state.start_asking());
        assert!(state.start_quitting());
        // Answering Cancel afterwards is too late.
        state.cancel();
        assert!(state.is_quitting());
        // Only one caller stops the server and exits.
        assert!(!state.start_quitting());
    }
}
