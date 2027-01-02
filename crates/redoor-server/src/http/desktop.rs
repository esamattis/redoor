//! Desktop mode (`redoor server --desktop`): the server as the sidecar of the desktop app.
//!
//! Everything the mode does differently lives behind [`DesktopMode`], so the rest of the
//! server only asks whether it is present. The differences: there is no `config.toml` and no
//! password login, the app signs its webview in with one-time links, this computer's device
//! always runs, and quitting stops every device instead of leaving the daemons behind.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::future::join_all;
use redoor_core::config::{AgentConfig, LocalAgentConfig};
use redoor_core::{log, log_error};
use redoor_protocol::ids::AgentId;
use redoor_protocol::wire::log::Level;
use serde::Deserialize;
use tokio::net::TcpListener;

use super::auth::{SessionCheck, SessionClient, new_session_secret, secret_hash};
use super::client_address::ClientAddress;
use super::error::ApiError;
use super::oidc::see_other;
use super::state::ServerState;
use super::user_state::write_private_file_atomically;
use crate::ssh::ManagedRemoteAction;
use crate::workspaces::{AgentKey, UserAccountStore, UserAgentsStore};

/// The only address desktop mode listens on. Not `localhost`, which can resolve to `::1`,
/// where another process could listen.
pub(crate) const LOOPBACK: &str = "127.0.0.1";
/// Workspace user of the desktop app unless [`DESKTOP_USER_ENV`] names another one.
pub(crate) const DEFAULT_DESKTOP_USER: &str = "local";
/// Names the workspace user, so the app can use the devices, tokens and keys of a user of an
/// installed server whose directories it shares through `REDOOR_APP_NAME`.
pub(crate) const DESKTOP_USER_ENV: &str = "REDOOR_DESKTOP_USER";
/// Orphan limit of local daemons. Only matters when the server dies without stopping them:
/// long enough for the app to start it again, short enough to not leave shells running.
pub(crate) const LOCAL_ORPHAN_TIMEOUT: Duration = Duration::from_secs(60);

/// Device name of the built-in device when the server creates it.
const BUILT_IN_DEVICE_NAME: &str = "local";
/// File in the data directory with the port of earlier runs. The port is part of the page's
/// origin, so a changing one would lose what the UI keeps in the webview.
const PORT_FILE: &str = "desktop-port";
/// Ports a first start picks from. Below the ranges Linux and macOS take outgoing
/// connections from, so the saved port is rarely in use at the next start.
const PORT_CANDIDATES: std::ops::Range<u16> = 20_000..32_768;
/// Random ports tried before the system picks one.
const PORT_ATTEMPTS: usize = 20;
/// How long a one-time sign-in link works.
const LOGIN_TOKEN_LIFETIME: Duration = Duration::from_secs(60);
/// Longest accepted redirect, well below what fits in a response header.
const MAX_REDIRECT_LEN: usize = 8 * 1024;
/// How long a shutdown works on stopping devices. The app kills the server a few seconds
/// later, so one unreachable device must not use up that time.
const DEVICE_STOP_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a daemon on this computer may take to stop before it is killed. Longer than the
/// agent spends on ending its language servers.
const LOCAL_STOP_GRACE: Duration = Duration::from_secs(5);
/// Part of [`DEVICE_STOP_TIMEOUT`] kept for killing a daemon and what its terminals left.
const KILL_RESERVE: Duration = Duration::from_secs(3);
/// How long a shutdown waits for a request that is changing devices.
const DEVICE_LOCK_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a shutdown waits for a daemon that is just being started, because a stop that
/// overtakes the start would not find it.
const DAEMON_START_WAIT: Duration = Duration::from_secs(5);

/// The state of a server running as the desktop app's sidecar.
pub(crate) struct DesktopMode {
    /// Workspace user every session signs in as.
    user: String,
    /// The device of this computer, which always runs and cannot be deleted.
    built_in: AgentKey,
    /// `http://127.0.0.1:<port>`.
    origin: String,
    /// Sign-in links the app asked for and did not open yet, by token hash.
    logins: Mutex<HashMap<String, PendingLogin>>,
}

/// What a one-time sign-in link does. Kept here rather than in the link, so nobody who sees
/// a link can change where it leads.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingLogin {
    /// Validated same-origin path to open after the sign-in.
    redirect: String,
    /// Unix seconds when the user confirmed a fresh sign-in in the app; `None` for the
    /// automatic one, which must not allow creating access tokens.
    authenticated_at: Option<i64>,
    /// When the link stops working.
    expires_at: Instant,
}

impl DesktopMode {
    /// Describes the mode for a server listening on `port` with an ensured built-in device.
    pub(crate) fn new(built_in: AgentKey, port: u16) -> Self {
        Self {
            user: built_in.owner().to_string(),
            built_in,
            origin: format!("http://{LOOPBACK}:{port}"),
            logins: Mutex::default(),
        }
    }

    /// Where the app finds the server.
    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }

    /// Whether `agent` is this computer's device.
    pub(crate) fn is_built_in(&self, agent: &AgentKey) -> bool {
        self.built_in == *agent
    }

    /// Creates a one-time sign-in link leading to `redirect`, or to `/` when that is missing
    /// or refused: the app waits for an answer, and the home page is a safe one.
    pub(crate) fn create_login_url(&self, redirect: Option<&str>, fresh: bool) -> Result<String> {
        let redirect = match redirect {
            None => "/".to_string(),
            Some(value) => safe_redirect(value).unwrap_or_else(|| {
                log!(
                    Level::Warning,
                    "Refused the redirect of a desktop sign-in; opening the home page instead"
                );
                "/".to_string()
            }),
        };
        let token = self.issue_token(redirect, fresh, Instant::now())?;
        Ok(format!(
            "{}/api/v1/desktop/login?token={token}",
            self.origin
        ))
    }

    /// Remembers a sign-in and returns the token that redeems it.
    fn issue_token(&self, redirect: String, fresh: bool, now: Instant) -> Result<String> {
        let token = new_session_secret()?;
        let login = PendingLogin {
            redirect,
            authenticated_at: fresh.then(|| jiff::Timestamp::now().as_second()),
            expires_at: now + LOGIN_TOKEN_LIFETIME,
        };
        let mut logins = self.logins.lock().expect("desktop logins poisoned");
        logins.retain(|_, login| login.expires_at > now);
        logins.insert(secret_hash(&token), login);
        Ok(token)
    }

    /// Takes the sign-in of `token`, which then never works again.
    fn redeem(&self, token: &str, now: Instant) -> Option<PendingLogin> {
        self.logins
            .lock()
            .expect("desktop logins poisoned")
            .remove(&secret_hash(token))
            .filter(|login| login.expires_at > now)
    }

    /// Starts this computer's device, which the app shows without the user starting it.
    pub(crate) async fn start_built_in(&self, state: &ServerState) -> Result<()> {
        let edit = state.lock_devices().await;
        edit.start(&self.built_in).await.map_err(|error| {
            anyhow::anyhow!("Failed to start the device of this computer: {error}")
        })?;
        Ok(())
    }

    /// Stops the daemon of every running device, with its shells, because the app quits.
    ///
    /// Everything happens at the same time and within [`DEVICE_STOP_TIMEOUT`]. Failures are
    /// only logged: a daemon that could not be reached ends at its orphan limit.
    pub(crate) async fn stop_devices(&self, state: &ServerState) {
        let deadline = tokio::time::Instant::now() + DEVICE_STOP_TIMEOUT;
        // Held to the end, so no request still running starts a device behind this stop.
        let control = tokio::time::timeout(DEVICE_LOCK_TIMEOUT, state.device_control.lock()).await;
        if control.is_err() {
            log!(
                Level::Warning,
                "Stopping the devices while a request is still changing one"
            );
        }
        let configs = match state.user_agents.list(&self.user).await {
            Ok(configs) => configs,
            Err(error) => {
                log_error!(error, "Failed to read the devices to stop");
                return;
            }
        };
        join_all(configs.iter().filter_map(|config| {
            let agent = AgentKey::new(&self.user, config.id()?.clone());
            Some(async move {
                let stop = stop_device(state, &agent, config, deadline);
                let result = tokio::time::timeout_at(deadline, stop)
                    .await
                    .unwrap_or_else(|_| Err("timed out".to_string()));
                if let Err(error) = result {
                    log!(
                        Level::Warning,
                        "Failed to stop a device on shutdown; its daemon ends at the orphan limit: device={agent}, error={error}"
                    );
                }
            })
        }))
        .await;
    }
}

/// Ends the session of one device and then its daemon, if one may run.
///
/// The supervisor is detached rather than asked to stop: it would retry a failing stop in the
/// background, while a shutdown needs to know when this one attempt is over.
async fn stop_device(
    state: &ServerState,
    agent: &AgentKey,
    config: &AgentConfig,
    deadline: tokio::time::Instant,
) -> Result<(), String> {
    let Some(watchdog) = state.watchdog_registry.lookup(&agent.watchdog_key()) else {
        return Ok(());
    };
    if watchdog.detach_without_daemon().await {
        return Ok(());
    }
    let _ = tokio::time::timeout(DAEMON_START_WAIT, watchdog.ensure_reported()).await;
    let stop = state
        .launcher
        .remote_job(agent.owner(), config, ManagedRemoteAction::Stop)
        .await;
    if let Err(error) = watchdog.detach().await {
        // A restart that turned into a shutdown has already detached it.
        log!(Level::Debug, "Supervisor not detached: {error}");
    }
    if matches!(config, AgentConfig::Local(_)) {
        // By force in the end: nobody is left who could stop a hanging daemon later.
        let grace = deadline
            .saturating_duration_since(tokio::time::Instant::now() + KILL_RESERVE)
            .min(LOCAL_STOP_GRACE);
        state.launcher.kill_local(agent.id(), grace).await?;
    } else {
        let stop = stop.ok_or("the device cannot be reached with its credentials")?;
        stop().await?;
    }
    log!(Level::Info, "Stopped a device on shutdown: device={agent}");
    Ok(())
}

impl ServerState {
    /// Whether `agent` is the desktop app's device of this computer.
    pub(crate) fn is_built_in(&self, agent: &AgentKey) -> bool {
        self.desktop
            .as_ref()
            .is_some_and(|desktop| desktop.is_built_in(agent))
    }

    /// Refuses an operation that would leave the desktop app without this computer's device.
    pub(crate) fn refuse_built_in(&self, agent: &AgentKey) -> Result<(), ApiError> {
        if self.is_built_in(agent) {
            return Err(ApiError::conflict(
                "The device of this computer always runs in the desktop app; it can only be restarted",
            ));
        }
        Ok(())
    }
}

/// Accepts `name` as the workspace user: any existing account, such as an OIDC user's email,
/// or a name that could be a configured login.
pub(crate) async fn check_user(name: &str, accounts: &UserAccountStore) -> Result<()> {
    if accounts.existing_agent_token(name).await.is_some() {
        return Ok(());
    }
    redoor_core::config::parse_server_username(name, DESKTOP_USER_ENV)
        .map(drop)
        .map_err(anyhow::Error::msg)
}

/// Makes sure `user` has a local device, which is the device of this computer, and returns it.
///
/// The first local entry counts, so an existing workspace keeps its own. Runs at startup,
/// before any request can change devices.
pub(crate) async fn ensure_built_in_device(
    user: &str,
    accounts: &UserAccountStore,
    user_agents: &UserAgentsStore,
) -> Result<AgentKey> {
    accounts
        .ensure_agent_token(user)
        .await
        .context("Failed to prepare the desktop user's workspace")?;
    let mut agents = user_agents.list(user).await?;
    let existing = agents.iter().find_map(|config| match config {
        AgentConfig::Local(config) => config.id.clone(),
        AgentConfig::SshBacked(_) => None,
    });
    if let Some(id) = existing {
        return Ok(AgentKey::new(user, id));
    }
    let id = AgentId::generate();
    agents.push(AgentConfig::Local(LocalAgentConfig {
        id: Some(id.clone()),
        name: Some(BUILT_IN_DEVICE_NAME.to_string()),
        home: None,
        terminal_env: Default::default(),
    }));
    user_agents
        .write_all(user, agents)
        .await
        .context("Failed to create the device of this computer")?;
    Ok(AgentKey::new(user, id))
}

/// Binds the loopback listener: on `port` when it is not 0, otherwise on the port of earlier
/// runs, which the first start chooses.
pub(crate) async fn bind_loopback(port: u16, data_dir: &Path) -> Result<TcpListener> {
    if port != 0 {
        return bind(port)
            .await
            .with_context(|| format!("Failed to bind to address {LOOPBACK}:{port}"));
    }
    let path = data_dir.join(PORT_FILE);
    if let Some(saved) = read_saved_port(&path).await? {
        match bind(saved).await {
            Ok(listener) => return Ok(listener),
            Err(error) => log!(
                Level::Warning,
                "The saved desktop port {saved} is not available; using another one for this run: {error}"
            ),
        }
        // Not saved: the usual port keeps the data of its origin for the next run.
        return bind(0).await.context("Failed to bind to a free port");
    }
    let listener = bind_new_port().await?;
    let port = listener.local_addr()?.port();
    tokio::fs::create_dir_all(data_dir).await?;
    write_private_file_atomically(
        &data_dir.join(".desktop-port.tmp"),
        &path,
        format!("{port}\n").as_bytes(),
    )
    .await
    .with_context(|| format!("Failed to write '{}'", path.display()))?;
    Ok(listener)
}

/// Binds one loopback port, 0 letting the system choose.
async fn bind(port: u16) -> std::io::Result<TcpListener> {
    TcpListener::bind((LOOPBACK, port)).await
}

/// Binds a free port worth saving; see [`PORT_CANDIDATES`].
async fn bind_new_port() -> Result<TcpListener> {
    for _ in 0..PORT_ATTEMPTS {
        if let Ok(listener) = bind(fastrand::u16(PORT_CANDIDATES)).await {
            return Ok(listener);
        }
    }
    bind(0).await.context("Failed to bind to a free port")
}

/// The port of earlier runs. A damaged file counts as none, so it cannot keep the app from
/// starting.
async fn read_saved_port(path: &Path) -> Result<Option<u16>> {
    match tokio::fs::read(path).await {
        Ok(contents) => Ok(String::from_utf8_lossy(&contents)
            .trim()
            .parse()
            .ok()
            .filter(|port| *port != 0)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("Failed to read '{}'", path.display())),
    }
}

/// Returns `value` as a normalized path on this server, or `None` when a browser could read it
/// as a URL of another site or it leads back to the login page.
///
/// It is checked after the URL parser resolved it the way a browser does, because dot segments
/// can uncover a second slash (`/.//host`). The percent-decoded path is checked too, so an
/// encoded slash cannot hide either form from us.
fn safe_redirect(value: &str) -> Option<String> {
    // Browsers strip tabs and newlines before they parse, and read `\` in a path as `/`.
    let path_end = value.find(['?', '#']).unwrap_or(value.len());
    if value.len() > MAX_REDIRECT_LEN
        || value.chars().any(char::is_control)
        || !value.starts_with('/')
        || value.starts_with("//")
        || value[..path_end].contains('\\')
    {
        return None;
    }
    let base = url::Url::parse(&format!("http://{LOOPBACK}/")).ok()?;
    let url = base.join(value).ok()?;
    if url.origin() != base.origin() {
        return None;
    }
    let path = percent_decode(url.path());
    if matches!(path.get(1), Some(b'/' | b'\\')) {
        return None;
    }
    let trimmed = path.len() - path.iter().rev().take_while(|byte| **byte == b'/').count();
    // The UI matches routes without case, and the login page would ask for a sign-in again.
    if path[..trimmed].eq_ignore_ascii_case(b"/login") {
        return None;
    }
    Some(url[url::Position::BeforePath..].to_string())
}

/// Decodes `%XX` once, as a router reading the path would; anything else is kept.
fn percent_decode(path: &str) -> Vec<u8> {
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escaped = (bytes[index] == b'%')
            .then(|| bytes.get(index + 1..index + 3))
            .flatten()
            .and_then(|hex| std::str::from_utf8(hex).ok())
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match escaped {
            Some(byte) => {
                decoded.push(byte);
                index += 3;
            }
            None => {
                decoded.push(bytes[index]);
                index += 1;
            }
        }
    }
    decoded
}

/// Query of the one-time sign-in link.
#[derive(Deserialize)]
pub(crate) struct DesktopLoginQuery {
    /// The token; a missing one is as wrong as an unknown one.
    #[serde(default)]
    token: String,
}

/// Route: `GET /api/v1/desktop/login` signs the app's webview in with a one-time token and
/// opens the page the app asked for.
///
/// A browser that is still signed in keeps its session unless the sign-in is a fresh one, so
/// opening another window neither ends the first window's session nor locks its vault. A
/// replaced session is not ended either, because other windows may still hold sockets on it.
pub(crate) async fn desktop_login_handler(
    State(state): State<ServerState>,
    client: ClientAddress,
    headers: HeaderMap,
    Query(query): Query<DesktopLoginQuery>,
) -> Result<Response, ApiError> {
    let desktop = state
        .desktop
        .as_ref()
        .ok_or_else(|| ApiError::not_found("This server does not run in the desktop app"))?;
    let login = desktop
        .redeem(&query.token, Instant::now())
        .ok_or_else(|| {
            ApiError::status(
                StatusCode::UNAUTHORIZED,
                "This sign-in link was used or has expired; open the page in the Redoor desktop app",
            )
        })?;
    let cookie = match state.auth.check_session(&headers).await {
        SessionCheck::Valid(_, _, recovery) if login.authenticated_at.is_none() => recovery,
        check => {
            if let SessionCheck::Reused(reused) = check {
                reused.forget(&state, Some(&client));
            }
            let session = state
                .auth
                .create_desktop_session(
                    desktop.user.clone(),
                    SessionClient::new(&client, &headers),
                    login.authenticated_at,
                )
                .await
                .map_err(|error| {
                    log_error!(error, "Failed to create a desktop session");
                    ApiError::internal("Failed to create session")
                })?;
            Some(session.cookie)
        }
    };
    // Smoke tests of the packaged app wait for this line; keep it stable.
    log!(
        Level::Info,
        "Desktop app signed in: user={}, fresh={}",
        desktop.user,
        login.authenticated_at.is_some()
    );
    let mut response = see_other(&login.redirect);
    if let Some(cookie) = cookie {
        response.headers_mut().insert(header::SET_COOKIE, cookie);
    }
    Ok(response.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_core::paths::AppPaths;
    use redoor_core::test_support::{TempDir, test_agent_id};

    /// A desktop mode for tests that need only its sign-in links.
    fn desktop() -> DesktopMode {
        DesktopMode::new(AgentKey::new("local", test_agent_id("built-in")), 4000)
    }

    /// Paths of the app survive, whatever their query and fragment hold.
    #[test]
    fn redirects_to_own_pages_are_kept() {
        for path in [
            "/",
            "/transfers?x=1",
            "/agents/local/browser/home/a%20b?line=3#L3",
            "/search?q=%5Cd%2B&url=https://example.com//x",
            "/search?q=\\d",
            "/login-help",
            "/files/%2e%2e%2e",
        ] {
            // Already normalized same-origin paths come back unchanged.
            assert_eq!(safe_redirect(path).as_deref(), Some(path));
        }
        // Dot segments are resolved the way a browser would.
        assert_eq!(safe_redirect("/a/../b").as_deref(), Some("/b"));
        // The result must fit in a header, so other characters are encoded.
        assert_eq!(safe_redirect("/ä b").as_deref(), Some("/%C3%A4%20b"));
    }

    /// Nothing a browser could read as another site, or as the login page, is accepted.
    #[test]
    fn hostile_redirects_are_refused() {
        for hostile in [
            "",
            "evil",
            "https://evil.example",
            "javascript:alert(1)",
            "//evil.example",
            "///evil.example",
            "/\\evil.example",
            "/a\\..\\..\\evil.example",
            "/\t/evil.example",
            "/\n/evil.example",
            "/x\r\nSet-Cookie: a=b",
            "/.//evil.example",
            "/a/..//evil.example",
            "/%2e//evil.example",
            "/%2Fevil.example",
            "/%5cevil.example",
            "/login",
            "/login/",
            "/LOGIN?redirect=/",
            "/%6Cogin",
            "/a/../login#x",
        ] {
            // Each form is either another origin for some parser or a login loop.
            assert_eq!(safe_redirect(hostile), None, "{hostile:?}");
        }
        // An oversized value would not fit in the response header.
        assert_eq!(safe_redirect(&format!("/{}", "a".repeat(9000))), None);
    }

    /// A link works once, within its lifetime, and only a fresh one proves the user's presence.
    #[test]
    fn login_tokens_are_single_use_and_expire() {
        let desktop = desktop();
        let now = Instant::now();
        let token = desktop
            .issue_token("/a".to_string(), false, now)
            .expect("token");
        let login = desktop.redeem(&token, now).expect("first use must work");
        // The link leads where the app asked and proves nothing about the user.
        assert_eq!(login.redirect, "/a");
        assert_eq!(login.authenticated_at, None);
        // The second use finds nothing.
        assert_eq!(desktop.redeem(&token, now), None);

        let token = desktop
            .issue_token("/".to_string(), true, now)
            .expect("token");
        // A link nobody opened in time is dead.
        assert_eq!(desktop.redeem(&token, now + LOGIN_TOKEN_LIFETIME), None);

        let token = desktop
            .issue_token("/".to_string(), true, now)
            .expect("token");
        let fresh = desktop.redeem(&token, now).expect("fresh login");
        // Only the confirmed sign-in counts as checking who is there.
        assert!(fresh.authenticated_at.is_some());
    }

    /// The link names the loopback address and never the place it leads to.
    #[test]
    fn login_urls_hide_the_redirect() {
        let url = desktop()
            .create_login_url(Some("/secret-page"), false)
            .expect("url");
        // A literal address cannot resolve to another listener.
        assert!(url.starts_with("http://127.0.0.1:4000/api/v1/desktop/login?token="));
        // The redirect stays on the server, where nobody can change it.
        assert!(!url.contains("secret-page"));
    }

    /// The first start saves its port, later ones reuse it, and a taken one is not replaced.
    #[tokio::test]
    async fn the_port_is_kept_between_runs() {
        let directory = TempDir::create();
        let data_dir = directory.path().join("data");
        let first = bind_loopback(0, &data_dir).await.expect("first start");
        let port = first.local_addr().expect("address").port();
        let saved = || async {
            tokio::fs::read_to_string(data_dir.join(PORT_FILE))
                .await
                .expect("port file")
        };
        // The next run must find the port this one chose.
        assert_eq!(saved().await.trim(), port.to_string());

        // While the port is taken, another run gets a different one ...
        let second = bind_loopback(0, &data_dir).await.expect("port taken");
        assert_ne!(second.local_addr().expect("address").port(), port);
        // ... without forgetting the usual one.
        assert_eq!(saved().await.trim(), port.to_string());

        drop(first);
        let third = bind_loopback(0, &data_dir).await.expect("port free again");
        // The origin, and what the webview stored for it, is back.
        assert_eq!(third.local_addr().expect("address").port(), port);

        // An explicit port is an instruction, so a taken one is an error.
        assert!(bind_loopback(port, &data_dir).await.is_err());
    }

    /// A damaged port file is replaced instead of keeping the app from starting.
    #[tokio::test]
    async fn a_damaged_port_file_is_replaced() {
        let directory = TempDir::create();
        tokio::fs::write(directory.path().join(PORT_FILE), "garbage")
            .await
            .expect("write");
        let listener = bind_loopback(0, directory.path()).await.expect("bind");
        let saved = tokio::fs::read_to_string(directory.path().join(PORT_FILE))
            .await
            .expect("port file");
        // The new port is saved like on a first start.
        assert_eq!(
            saved.trim(),
            listener.local_addr().expect("address").port().to_string()
        );
    }

    /// The device of this computer is created once, and an existing local one is taken over.
    #[tokio::test]
    async fn the_built_in_device_is_ensured() {
        let directory = TempDir::create();
        let paths = AppPaths::for_home("redoor", directory.path());
        let accounts = UserAccountStore::new(paths.clone());
        let user_agents = UserAgentsStore::new(paths);
        let created = ensure_built_in_device("local", &accounts, &user_agents)
            .await
            .expect("create");
        let again = ensure_built_in_device("local", &accounts, &user_agents)
            .await
            .expect("reuse");
        // The second start finds the device of the first.
        assert_eq!(created, again);
        assert_eq!(user_agents.list("local").await.expect("list").len(), 1);

        let own = test_agent_id("own");
        let local = |id: AgentId| {
            AgentConfig::Local(LocalAgentConfig {
                id: Some(id),
                name: Some("mine".to_string()),
                home: None,
                terminal_env: Default::default(),
            })
        };
        user_agents
            .write_all("alice", vec![local(own.clone()), local(test_agent_id("b"))])
            .await
            .expect("seed");
        let built_in = ensure_built_in_device("alice", &accounts, &user_agents)
            .await
            .expect("existing");
        // The first local device of the workspace is used, and none is added.
        assert_eq!(built_in, AgentKey::new("alice", own));
        assert_eq!(user_agents.list("alice").await.expect("list").len(), 2);
    }

    /// The user name follows the rules of a configured login, except for existing accounts.
    #[tokio::test]
    async fn the_desktop_user_is_checked() {
        let directory = TempDir::create();
        let accounts = UserAccountStore::new(AppPaths::for_home("redoor", directory.path()));
        // A new workspace needs a portable name.
        assert!(check_user("alice", &accounts).await.is_ok());
        let error = check_user("alice@example.org", &accounts)
            .await
            .expect_err("no such account");
        // The message names the variable to fix.
        assert!(error.to_string().contains(DESKTOP_USER_ENV), "{error}");
        accounts
            .ensure_agent_token("alice@example.org")
            .await
            .expect("account");
        // An OIDC user that exists may be chosen although no config could name it.
        assert!(check_user("alice@example.org", &accounts).await.is_ok());
    }
}
