//! The app's windows: opening them, signing them in and keeping them on a running server.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Mutex, MutexGuard,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use tauri::{
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    webview::{NewWindowResponse, PageLoadEvent},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use tokio::{
    sync::{mpsc, oneshot},
    time::{sleep, timeout},
};

use crate::{
    downloads::{self, Downloads},
    error_page,
    log::log,
    login_guard::LoginGuard,
    navigation::{self, Decision, SHELL_SCHEME},
    opener,
    protocol::LoginRequest,
    quit::QuitState,
    sidecar::{Failure, Sidecar, State},
};

/// Page without content or scripts, which replaces the others while quitting.
const BLANK_PAGE: &str = "about:blank";

/// Time for writes that a page sends when it is hidden or left. They only go to this computer.
const PAGE_WRITE_TIME: Duration = Duration::from_millis(250);

/// A stuck page cannot be unloaded, and has nothing left to send either.
const UNLOAD_LIMIT: Duration = Duration::from_secs(2);

/// Shared state of the app, kept by Tauri.
pub struct Shell {
    /// The server behind all windows.
    pub sidecar: Sidecar,
    /// Downloads of all windows.
    pub downloads: Downloads,
    /// Progress of quitting.
    pub quit: QuitState,
    /// What the windows need across events.
    windows: Mutex<Windows>,
    /// Makes window labels unique, since Tauri refuses repeated ones.
    next_window: AtomicUsize,
}

/// Bookkeeping by window label.
#[derive(Default)]
struct Windows {
    /// Detects pages that keep asking to sign in.
    logins: LoginGuard,
    /// Where windows were when the server went away.
    resume: HashMap<String, String>,
    /// Zoom factors that differ from 1.
    zoom: HashMap<String, f64>,
    /// Window the menu acts on. An open menu can take the focus away from it.
    last_focused: Option<String>,
    /// What the error page shows.
    failure: Option<Failure>,
    /// Windows the shell itself takes to another page, which a page must not hold up.
    leaving: HashSet<String>,
    /// Told when a page was unloaded for quitting.
    unloaded: Option<mpsc::UnboundedSender<()>>,
}

impl Shell {
    /// Starts out without windows; [`follow_sidecar`] opens the first one.
    pub fn new(sidecar: Sidecar) -> Self {
        Self {
            sidecar,
            downloads: Downloads::default(),
            quit: QuitState::default(),
            windows: Mutex::default(),
            next_window: AtomicUsize::new(1),
        }
    }

    /// Locks the bookkeeping for a few statements; never held across an await.
    fn lock_windows(&self) -> MutexGuard<'_, Windows> {
        self.windows.lock().expect("no panic while locked")
    }

    /// Failure for the error page.
    pub fn failure(&self) -> Option<Failure> {
        self.lock_windows().failure.clone()
    }

    /// Remembers the window the user works in.
    pub fn focused(&self, label: &str) {
        self.lock_windows().last_focused = Some(label.to_owned());
    }

    /// Forgets a closed window.
    pub fn closed(&self, label: &str) {
        let mut windows = self.lock_windows();
        windows.logins.forget(label);
        windows.resume.remove(label);
        windows.leaving.remove(label);
        windows.zoom.remove(label);
        if windows.last_focused.as_deref() == Some(label) {
            windows.last_focused = None;
        }
    }

    /// Notes that a window arrived at a page, after which the page may hold up leaving again.
    fn arrived(&self, label: &str, url: &Url) {
        let mut windows = self.lock_windows();
        windows.leaving.remove(label);
        if url.as_str() == BLANK_PAGE
            && let Some(unloaded) = &windows.unloaded
        {
            let _ = unloaded.send(());
        }
    }

    /// Whether the shell is taking the window away from its page.
    #[cfg(target_os = "linux")]
    fn is_leaving(&self, label: &str) -> bool {
        self.lock_windows().leaving.contains(label)
    }

    /// Changes the zoom factor of a window with `change` and returns the new one.
    pub fn change_zoom(&self, label: &str, change: impl FnOnce(f64) -> f64) -> f64 {
        let mut windows = self.lock_windows();
        let zoom = windows.zoom.entry(label.to_owned()).or_insert(1.0);
        *zoom = change(*zoom).clamp(0.5, 3.0);
        *zoom
    }
}

/// The window a menu command or dialog belongs to.
pub fn current_window(app: &AppHandle) -> Option<WebviewWindow> {
    let last_focused = app.state::<Shell>().lock_windows().last_focused.clone();
    last_focused
        .and_then(|label| app.get_webview_window(&label))
        .or_else(|| app.webview_windows().into_values().next())
}

/// Brings the app to the front, for a second start and the Dock icon.
pub fn show(app: &AppHandle) {
    match current_window(app) {
        Some(window) => {
            for result in [window.show(), window.unminimize(), window.set_focus()] {
                if let Err(error) = result {
                    log!("The window was not brought to the front: {error}");
                }
            }
        }
        // Before the first window there is nothing to show yet.
        None if app.state::<Shell>().sidecar.origin().is_some() => open_new_window(app),
        None => {}
    }
}

/// Opens another window on the start page.
pub fn open_new_window(app: &AppHandle) {
    match app.state::<Shell>().sidecar.origin() {
        Some(origin) => open_window(app, origin),
        None => open_window(app, error_page::error_url()),
    }
}

/// Opens a window. Runs in a task, because building one inside a webview callback can deadlock.
fn open_window(app: &AppHandle, url: Url) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = build_window(&app, url) {
            log!("The window was not opened: {error}");
        }
    });
}

/// Creates a window with all the handlers that keep the page inside its limits.
fn build_window(app: &AppHandle, url: Url) -> tauri::Result<WebviewWindow> {
    let number = app
        .state::<Shell>()
        .next_window
        .fetch_add(1, Ordering::Relaxed);
    let label = format!("window-{number}");
    let target = if url.scheme() == SHELL_SCHEME {
        WebviewUrl::CustomProtocol(url)
    } else {
        WebviewUrl::External(url)
    };
    let builder = WebviewWindowBuilder::new(app, &label, target)
        .title("Redoor")
        .inner_size(1280.0, 860.0)
        .min_inner_size(360.0, 400.0)
        // Cookies and storage must not mix with those of other webview apps. macOS separates
        // them by the bundle identifier and ignores this.
        .data_directory(app.path().app_local_data_dir()?.join("webview"))
        // Tauri's handler would take file drops away from the page's upload areas.
        .disable_drag_drop_handler()
        // Copying from the terminal and file paths uses the clipboard API.
        .enable_clipboard_access()
        .on_navigation({
            let app = app.clone();
            let label = label.clone();
            move |url| navigate(&app, &label, url)
        })
        .on_new_window({
            let app = app.clone();
            move |url, _| {
                open_link(&app, url);
                NewWindowResponse::Deny
            }
        })
        .on_page_load(|window, page| {
            if matches!(page.event(), PageLoadEvent::Finished) {
                window.state::<Shell>().arrived(window.label(), page.url());
            }
        })
        .on_document_title_changed(|window, title| {
            let title = if title.is_empty() { "Redoor" } else { &title };
            if let Err(error) = window.set_title(title) {
                log!("The window title was not changed: {error}");
            }
        });
    #[cfg(target_os = "macos")]
    let builder = builder.on_download(downloads::on_event);
    let window = builder.build()?;
    #[cfg(target_os = "linux")]
    {
        leave_without_questions(&window)?;
        // All windows share one web context, where every new one adds a handler of its own.
        downloads::attach(&window)?;
    }
    Ok(window)
}

/// Answers the "leave this page?" question of a page when the shell takes the window elsewhere:
/// after a server restart it could not save anything anyway, and when quitting the user has
/// already agreed. Questions about the user's own navigation are still shown. WKWebView never
/// shows any.
#[cfg(target_os = "linux")]
fn leave_without_questions(window: &WebviewWindow) -> tauri::Result<()> {
    use webkit2gtk::{ScriptDialogType, WebViewExt};

    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    window.with_webview(move |webview| {
        webview.inner().connect_script_dialog(move |_, dialog| {
            let answer = dialog.dialog_type() == ScriptDialogType::BeforeUnloadConfirm
                && app.state::<Shell>().is_leaving(&label);
            if answer {
                dialog.confirm_set_confirmed(true);
            }
            answer
        });
    })
}

/// Unloads all pages before quitting, so that they can send their drafts to the server.
pub async fn unload_pages(app: &AppHandle) {
    let windows = app.webview_windows();
    // Stopping devices can take seconds, in which the windows would only look broken. Hidden
    // pages also write what is too big to be sent while unloading.
    for window in windows.values() {
        if let Err(error) = window.hide() {
            log!("The window was not hidden: {error}");
        }
    }
    sleep(PAGE_WRITE_TIME).await;
    let (sender, mut unloaded) = mpsc::unbounded_channel();
    app.state::<Shell>().lock_windows().unloaded = Some(sender);
    let blank = Url::parse(BLANK_PAGE).expect("the address is valid");
    for window in windows.values() {
        navigate_window(window, blank.clone());
    }
    let all_unloaded = async {
        for _ in 0..windows.len() {
            unloaded.recv().await;
        }
    };
    if timeout(UNLOAD_LIMIT, all_unloaded).await.is_err() {
        log!("A page was not unloaded in time");
    }
    sleep(PAGE_WRITE_TIME).await;
}

/// Applies the navigation policy with what is known about the server now.
fn decide(app: &AppHandle, url: &Url) -> Decision {
    let page_origin = app.state::<Shell>().sidecar.page_origin();
    let runs = page_origin.as_ref().is_some_and(|(_, runs)| *runs);
    navigation::decide(url, page_origin.as_ref().map(|(origin, _)| origin), runs)
}

/// Decides about a navigation of a window; `true` lets the webview load it.
fn navigate(app: &AppHandle, label: &str, url: &Url) -> bool {
    match decide(app, url) {
        Decision::Allow => return true,
        Decision::SignIn(request) => {
            let (app, label) = (app.clone(), label.to_owned());
            tauri::async_runtime::spawn(async move { sign_in(&app, &label, request).await });
        }
        Decision::Retry => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { retry(&app).await });
        }
        Decision::OpenExternally => opener::open(url.clone()),
        Decision::Deny => log!("Blocked a link of type {}", url.scheme()),
    }
    false
}

/// Opens a link that asked for a new window or tab.
fn open_link(app: &AppHandle, url: Url) {
    match decide(app, &url) {
        // The login page works too: the new window's own navigation handler signs it in.
        Decision::Allow | Decision::SignIn(_) => open_window(app, url),
        Decision::OpenExternally => opener::open(url),
        Decision::Retry | Decision::Deny => {
            log!("Blocked a new window of type {}", url.scheme());
        }
    }
}

/// Signs a window in and continues at the requested page.
async fn sign_in(app: &AppHandle, label: &str, request: LoginRequest) {
    let shell = app.state::<Shell>();
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    if request.fresh {
        // This is what replaces typing the password again, so a page cannot skip it.
        if !confirm_fresh_sign_in(&window).await {
            return;
        }
    } else if !shell.lock_windows().logins.allow(label, Instant::now()) {
        if let Some(path) = request.redirect {
            shell.lock_windows().resume.insert(label.to_owned(), path);
        }
        show_failure(
            app,
            &window,
            Failure {
                message: "Signing in to the server does not work.".into(),
                details: String::new(),
            },
        );
        return;
    }
    match shell.sidecar.login(&request).await {
        Ok(url) => navigate_window(&window, url),
        // When the server failed, `follow_sidecar` already shows why.
        Err(_) if shell.sidecar.origin().is_none() => {}
        Err(message) => show_failure(
            app,
            &window,
            Failure {
                message,
                details: String::new(),
            },
        ),
    }
}

/// Asks before giving a page the rights of a recent sign-in.
async fn confirm_fresh_sign_in(window: &WebviewWindow) -> bool {
    let (sender, answer) = oneshot::channel();
    window
        .dialog()
        .message(
            "This lets Redoor manage access tokens and other protected settings for a few minutes.",
        )
        .title("Confirm that it is you")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Continue".into(),
            "Cancel".into(),
        ))
        .parent(window)
        .show(move |confirmed| {
            let _ = sender.send(confirmed);
        });
    answer.await.unwrap_or(false)
}

/// Loads a page chosen by the shell.
fn navigate_window(window: &WebviewWindow, url: Url) {
    window
        .state::<Shell>()
        .lock_windows()
        .leaving
        .insert(window.label().to_owned());
    if let Err(error) = window.navigate(url) {
        log!("The page was not opened: {error}");
    }
}

/// Puts a window on the error page.
fn show_failure(app: &AppHandle, window: &WebviewWindow, failure: Failure) {
    app.state::<Shell>().lock_windows().failure = Some(failure);
    navigate_window(window, error_page::error_url());
}

/// Handles the Retry button, which also appears while the server itself is fine.
async fn retry(app: &AppHandle) {
    let shell = app.state::<Shell>();
    for window in app.webview_windows().into_values() {
        if !is_shell_page(&window) {
            continue;
        }
        shell.lock_windows().logins.forget(window.label());
        if shell.sidecar.origin().is_some() {
            let redirect = shell.lock_windows().resume.remove(window.label());
            let request = LoginRequest {
                redirect,
                fresh: false,
            };
            sign_in(app, window.label(), request).await;
        } else {
            navigate_window(&window, error_page::starting_url());
        }
    }
    shell.sidecar.retry();
}

/// Whether the window shows one of the shell's own pages.
fn is_shell_page(window: &WebviewWindow) -> bool {
    window.url().is_ok_and(|url| url.scheme() == SHELL_SCHEME)
}

/// Keeps the windows in line with the server until the app quits.
///
/// A restart on the same port needs nothing here: the page reconnects by itself and goes to
/// `/login` when its session ended.
pub async fn follow_sidecar(app: AppHandle) {
    let mut states = app.state::<Shell>().sidecar.watch();
    let mut last_origin: Option<Url> = None;
    loop {
        let state = states.borrow_and_update().clone();
        match state {
            State::Starting(_) => {}
            State::Ready(origin) => {
                server_ready(&app, &origin, last_origin.as_ref()).await;
                last_origin = Some(origin);
            }
            State::Failed(failure) => server_failed(&app, failure, last_origin.as_ref()),
            State::Stopped => return,
        }
        if states.changed().await.is_err() {
            return;
        }
    }
}

/// Opens the first window, or brings back those that cannot continue by themselves.
async fn server_ready(app: &AppHandle, origin: &Url, last_origin: Option<&Url>) {
    let shell = app.state::<Shell>();
    shell.lock_windows().failure = None;
    let windows = app.webview_windows();
    if windows.is_empty() {
        match shell.sidecar.login(&LoginRequest::default()).await {
            Ok(url) => open_window(app, url),
            Err(message) => {
                shell.lock_windows().failure = Some(Failure {
                    message,
                    details: String::new(),
                });
                open_window(app, error_page::error_url());
            }
        }
        return;
    }
    let moved = last_origin.is_some_and(|last| last != origin);
    for window in windows.into_values() {
        if !moved && !is_shell_page(&window) {
            continue;
        }
        let current = window
            .url()
            .ok()
            .zip(last_origin)
            .and_then(|(url, last)| navigation::resume_path(&url, last));
        let redirect = current.or_else(|| shell.lock_windows().resume.remove(window.label()));
        let request = LoginRequest {
            redirect,
            fresh: false,
        };
        sign_in(app, window.label(), request).await;
    }
}

/// Shows why there is no server, in every window or in a first one.
fn server_failed(app: &AppHandle, failure: Failure, last_origin: Option<&Url>) {
    let shell = app.state::<Shell>();
    shell.lock_windows().failure = Some(failure);
    let windows = app.webview_windows();
    if windows.is_empty() {
        open_window(app, error_page::error_url());
    }
    for window in windows.into_values() {
        if let (Ok(url), Some(origin)) = (window.url(), last_origin)
            && let Some(path) = navigation::resume_path(&url, origin)
        {
            shell
                .lock_windows()
                .resume
                .insert(window.label().to_owned(), path);
        }
        navigate_window(&window, error_page::error_url());
    }
}
