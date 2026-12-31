//! Every language server of the agent process.
//!
//! Servers belong to the process, not to a connection, so they keep their loaded project
//! while the redoor server restarts or the network drops. The registry is the only place
//! runs are created, found and forgotten.

use super::discovery::{self, LoginPath};
use super::logs::ServerLogs;
use super::process::{self, signal_trees};
use super::session::{ServerHandle, SessionConfig, failed_to_start, spawn_session};
use super::usage::list_processes;
use nix::sys::signal::Signal;
use redoor_core::log;
use redoor_protocol::{
    api::language_servers::{
        DiscoverLanguageServerRequest, DiscoverLanguageServerResponse, LanguageServerInfo,
        LanguageServerList, LanguageServerLogResponse, LanguageServerStatus,
        StartLanguageServerRequest,
    },
    ids::{LanguageServerId, UnixTimestampMillis},
    wire::{command::CommandErrorKind, log::Level, request::CommandError},
};
use std::ffi::OsString;
use std::path::Path;
use std::sync::{
    Arc, Mutex, MutexGuard, PoisonError,
    atomic::{AtomicBool, Ordering},
};
use tokio::sync::OwnedMutexGuard;

/// Servers one agent runs at once. Each can take gigabytes, so a forgotten project must not
/// exhaust the device before the idle limits stop its server.
const MAX_LIVE_SERVERS: usize = 6;
/// How long to wait for a killed server to be gone. It takes about a millisecond unless the
/// process is stuck in the kernel, and a restart must not wait for that.
const REAP_LIMIT: std::time::Duration = std::time::Duration::from_millis(500);
/// Stopped runs kept so their logs can still be read.
const MAX_STOPPED_SERVERS: usize = 10;

/// Cheap-to-clone handle to the process's servers. The list's lock is never held across
/// `.await`.
#[derive(Clone, Default)]
pub(crate) struct LanguageServers {
    servers: Arc<Mutex<Vec<ServerHandle>>>,
    /// Held while a server is looked up and started, so two windows that start the same
    /// project at once get one server.
    starting: Arc<tokio::sync::Mutex<()>>,
    login_path: LoginPath,
    /// Set when the agent process ends; written and checked under the list's lock.
    closed: Arc<AtomicBool>,
}

impl LanguageServers {
    /// Locks the list, tolerating poison because every operation leaves it valid.
    fn servers(&self) -> MutexGuard<'_, Vec<ServerHandle>> {
        self.servers.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Finds the servers that fit a file without running anything of its project.
    pub(crate) async fn discover(
        &self,
        request: DiscoverLanguageServerRequest,
    ) -> Result<DiscoverLanguageServerResponse, CommandError> {
        let path = absolute(&request.path)?;
        Ok(discovery::discover(path, &request.servers, &self.login_path).await)
    }

    /// Lists every run, oldest first, with the live ones' resource use sampled now.
    pub(crate) async fn list(&self) -> LanguageServerList {
        let handles = self.servers().clone();
        // Reading the process table is wasted while nothing runs.
        let system = if handles.iter().any(|server| !server.is_stopped()) {
            redoor_core::logging::spawn_blocking_in_user_scope(list_processes)
                .await
                .ok()
        } else {
            None
        };
        let servers = handles
            .iter()
            .map(|server| {
                let mut info = server.info();
                if let (Some(system), Some(tree)) = (&system, server.tree)
                    && !server.is_stopped()
                {
                    info.usage = server
                        .usage
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .sample(system, tree);
                }
                info
            })
            .collect();
        LanguageServerList { servers }
    }

    /// Starts a server, or answers with the live one of the same kind and root.
    pub(crate) async fn start(
        &self,
        mut request: StartLanguageServerRequest,
    ) -> Result<LanguageServerInfo, CommandError> {
        validate(&mut request).await?;
        let starting = self.starting.clone().lock_owned().await;
        let live = self.live(&request);
        if let Some(server) = live.iter().find(|server| !server.is_stopping()) {
            return Ok(server.info());
        }
        let start = self.prepare(request).await?;
        let previous = self.replaceable(live, &start)?;
        self.replace(starting, previous, start).await
    }

    /// Live runs of the project a request is about: at most one, plus one that is ending.
    fn live(&self, request: &StartLanguageServerRequest) -> Vec<ServerHandle> {
        self.servers()
            .iter()
            .filter(|server| {
                let info = server.info();
                !server.is_stopped()
                    && info.config_id == request.config_id
                    && info.project_root == request.project_root
            })
            .cloned()
            .collect()
    }

    /// Every run a start puts an end to: the project's own `live` ones and those it names.
    /// Refused when the new server's program is missing while one of them still works.
    fn replaceable(
        &self,
        mut live: Vec<ServerHandle>,
        start: &PreparedStart,
    ) -> Result<Vec<ServerHandle>, CommandError> {
        for id in &start.request.stops {
            if live.iter().all(|server| server.info().id != *id) {
                live.extend(self.get(*id).filter(|server| !server.is_stopped()));
            }
        }
        if let Some(problem) = &start.problem
            && let Some(server) = live.iter().find(|server| !server.is_stopping())
        {
            return Err(CommandError::new(
                CommandErrorKind::Conflict,
                format!("{problem}; {} keeps running", server.info().name),
            ));
        }
        Ok(live)
    }

    /// Finds out everything a start needs, without changing anything.
    async fn prepare(
        &self,
        request: StartLanguageServerRequest,
    ) -> Result<PreparedStart, CommandError> {
        let path = match request.env.get("PATH") {
            Some(path) => OsString::from(path),
            None => self.login_path.get().await,
        };
        let (command, problem) = self.command(&request, &path).await?;
        Ok(PreparedStart {
            command,
            problem,
            path,
            request,
        })
    }

    /// Stops the project's previous runs, because two servers must not work on one project,
    /// and starts the new one.
    ///
    /// Runs in a task of its own: the command is dropped when the connection to the redoor
    /// server ends, and dropped between the two steps it would cost the project its server.
    /// `starting` is held until the end, as another start must not see the state in between.
    async fn replace(
        &self,
        starting: OwnedMutexGuard<()>,
        previous: Vec<ServerHandle>,
        start: PreparedStart,
    ) -> Result<LanguageServerInfo, CommandError> {
        let servers = self.clone();
        redoor_core::logging::spawn_in_user_scope(async move {
            let _starting = starting;
            for server in previous {
                server.stop().await;
            }
            servers.launch(start)
        })
        .await
        .map_err(|error| {
            CommandError::new(
                CommandErrorKind::ServiceUnavailable,
                format!("The start was interrupted: {error}"),
            )
        })?
    }

    /// Starts a prepared run and lists it, unless the agent ends or runs too many already.
    fn launch(&self, start: PreparedStart) -> Result<LanguageServerInfo, CommandError> {
        let mut servers = self.servers();
        if self.closed.load(Ordering::Acquire) {
            return Err(CommandError::new(
                CommandErrorKind::ServiceUnavailable,
                "The agent is shutting down",
            ));
        }
        let running = servers.iter().filter(|server| !server.is_stopped()).count();
        if running >= MAX_LIVE_SERVERS {
            return Err(CommandError::new(
                CommandErrorKind::Conflict,
                format!(
                    "{MAX_LIVE_SERVERS} language servers already run on this device; stop one first"
                ),
            ));
        }
        let server = start.launch();
        let info = server.info();
        servers.push(server);
        forget_oldest_stopped(&mut servers);
        Ok(info)
    }

    /// Resolves the program in `request.command` for `request.project_root` and `path`. A
    /// program that is not found is returned as it was configured, with the reason.
    async fn command(
        &self,
        request: &StartLanguageServerRequest,
        path: &OsString,
    ) -> Result<(Vec<String>, Option<String>), CommandError> {
        let root = Path::new(&request.project_root);
        let mut command = request.command.clone();
        // Built-in TypeScript hook: verify version >= 7 and prefer the native binary.
        if discovery::is_default_typescript_command(&request.config_id, &command) {
            let program = discovery::resolve_installation(&request.config_id, &command, root, path)
                .await
                .program
                .map_err(|problem| CommandError::new(CommandErrorKind::Conflict, problem))?;
            command[0] = program.to_string_lossy().into_owned();
            return Ok((command, None));
        }
        // Resolved here, because a spawn would look in the agent's own `PATH` and directory.
        let resolved = discovery::resolve_installation(&request.config_id, &command, root, path)
            .await
            .program;
        let problem = match resolved {
            Ok(resolved) => {
                command[0] = resolved.to_string_lossy().into_owned();
                None
            }
            Err(problem) => Some(problem),
        };
        Ok((command, problem))
    }

    /// Replaces the project's server with a new run. `id` names the run the caller saw, which
    /// may have stopped and been followed by another one; then that one is replaced, because
    /// a restart is what applies changed settings.
    pub(crate) async fn restart(
        &self,
        id: LanguageServerId,
        mut request: StartLanguageServerRequest,
    ) -> Result<LanguageServerInfo, CommandError> {
        validate(&mut request).await?;
        let info = self.require(id)?.info();
        if info.config_id != request.config_id || info.project_root != request.project_root {
            return Err(invalid("The language server belongs to another project"));
        }
        let starting = self.starting.clone().lock_owned().await;
        // Everything that can be wrong is checked while the old server still runs, so a typo
        // does not cost its loaded project.
        let start = self.prepare(request).await?;
        let live = self.live(&start.request);
        let previous = self.replaceable(live, &start)?;
        self.replace(starting, previous, start).await
    }

    /// Stops a live run, keeping its entry, or forgets a stopped one. Returns whether the run
    /// existed.
    pub(crate) async fn stop(&self, id: LanguageServerId) -> bool {
        let Some(server) = self.get(id) else {
            return false;
        };
        if server.is_stopped() {
            self.servers().retain(|server| server.info().id != id);
        } else {
            server.stop().await;
        }
        true
    }

    /// Reads a run's log after a position.
    pub(crate) fn logs(
        &self,
        id: LanguageServerId,
        after: Option<u64>,
    ) -> Result<LanguageServerLogResponse, CommandError> {
        Ok(self.require(id)?.logs.after(after))
    }

    /// The run with this id, if it is still known.
    pub(crate) fn get(&self, id: LanguageServerId) -> Option<ServerHandle> {
        self.servers()
            .iter()
            .find(|server| server.info().id == id)
            .cloned()
    }

    /// The run with this id, or the error for one that was forgotten.
    fn require(&self, id: LanguageServerId) -> Result<ServerHandle, CommandError> {
        self.get(id).ok_or_else(|| {
            CommandError::new(
                CommandErrorKind::NotFound,
                "Language server no longer exists",
            )
        })
    }

    /// Kills every live server at once and refuses new ones, because the agent process is
    /// about to end or be replaced. Closing their pipes makes well-behaved servers exit, but
    /// not their helpers. Blocks shortly to list processes; nothing else runs after it.
    pub(crate) fn kill_all(&self) {
        // Starts check the flag under the same lock, so none can slip in behind the listing.
        let servers = self.servers();
        self.closed.store(true, Ordering::Release);
        let trees: Vec<_> = servers
            .iter()
            .filter(|server| !server.is_stopped())
            .filter_map(|server| server.tree)
            .collect();
        if !trees.is_empty() {
            signal_trees(&trees, Signal::SIGKILL);
            for tree in trees {
                tree.reap(REAP_LIMIT);
            }
        }
    }
}

/// A start that only needs its process.
struct PreparedStart {
    request: StartLanguageServerRequest,
    command: Vec<String>,
    /// Why the program cannot be started. It is never handed to the system then, which would
    /// search a relative entry of `PATH` in the project and run whatever has that name.
    problem: Option<String>,
    path: OsString,
}

impl PreparedStart {
    /// Starts the process and its session. A program that cannot be started gives a stopped run,
    /// so the user finds the reason where every other failure is shown.
    fn launch(self) -> ServerHandle {
        let Self {
            request,
            command,
            problem,
            path,
        } = self;
        let logs = ServerLogs::default();
        logs.redoor(format!("Starting: {}", command.join(" ")));
        if !request.env.is_empty() {
            // Only the names: the values can be secrets.
            let names: Vec<_> = request.env.keys().map(String::as_str).collect();
            logs.redoor(format!("Extra environment: {}", names.join(", ")));
        }
        let started = match problem {
            Some(problem) => Err(std::io::Error::other(problem)),
            None => process::spawn(&command, &request.project_root, &path, &request.env),
        };
        let now = UnixTimestampMillis::now();
        let info = LanguageServerInfo {
            id: LanguageServerId::new(),
            config_id: request.config_id,
            name: request.name,
            config_path: request.config_path,
            project_root: request.project_root,
            command,
            version: None,
            status: LanguageServerStatus::Starting,
            started_at: now,
            last_used_at: now,
            attached: false,
            activity: None,
            usage: None,
            timeouts: request.timeouts,
        };
        match started {
            Ok(io) => {
                let pid = io.tree.map(|tree| tree.leader()).unwrap_or_default();
                logs.redoor(format!("Running as process {pid}"));
                log!(
                    Level::Info,
                    "Language server started: id={}, config_id={}, root={}, pid={}",
                    info.id,
                    info.config_id,
                    info.project_root,
                    pid
                );
                let config = SessionConfig {
                    settings: request.settings,
                    settings_sections: request.settings_sections,
                    watch_files: request.watch_files,
                    watch_extensions: request.watch_extensions.into_iter().collect(),
                };
                spawn_session(info, config, io, logs)
            }
            Err(error) => {
                let message = format!("Could not start {}: {error}", info.command[0]);
                failed_to_start(info, logs, message)
            }
        }
    }
}

/// Forgets the oldest stopped runs above the limit.
fn forget_oldest_stopped(servers: &mut Vec<ServerHandle>) {
    let stopped = servers.iter().filter(|server| server.is_stopped()).count();
    let mut excess = stopped.saturating_sub(MAX_STOPPED_SERVERS);
    servers.retain(|server| {
        let forget = excess > 0 && server.is_stopped();
        excess -= usize::from(forget);
        !forget
    });
}

/// Checks a start request at the command's trust boundary and normalizes its root, which
/// identifies the project.
async fn validate(request: &mut StartLanguageServerRequest) -> Result<(), CommandError> {
    let root = absolute(&request.project_root)?;
    if !tokio::fs::metadata(root)
        .await
        .is_ok_and(|metadata| metadata.is_dir())
    {
        return Err(invalid("The project root is not a directory"));
    }
    // Rebuilt from its components, which drops a trailing slash.
    request.project_root = root
        .components()
        .collect::<std::path::PathBuf>()
        .display()
        .to_string();
    if request.config_id.trim().is_empty() {
        return Err(invalid("The server config id is empty"));
    }
    if request.name.trim().is_empty() {
        return Err(invalid("The server name is empty"));
    }
    if request
        .command
        .first()
        .is_none_or(|program| program.is_empty())
    {
        return Err(invalid("The command is empty"));
    }
    if request.command.iter().any(|part| part.contains('\0')) {
        return Err(invalid("The command must not contain NUL characters"));
    }
    for (name, value) in &request.env {
        if name.is_empty() || name.contains(['=', '\0']) || value.contains('\0') {
            return Err(invalid(format!("Invalid environment variable '{name}'")));
        }
    }
    if !request.settings.is_object() && !request.settings.is_null() {
        return Err(invalid("The settings must be a JSON object"));
    }
    Ok(())
}

/// Takes a path that must be absolute, since the agent has no directory a client could mean.
fn absolute(path: &str) -> Result<&Path, CommandError> {
    let path = Path::new(path);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err(invalid("The path must be absolute"))
    }
}

/// The error for a request the user has to correct.
fn invalid(message: impl Into<String>) -> CommandError {
    CommandError::new(CommandErrorKind::InvalidInput, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_protocol::api::language_servers::LanguageServerStopReason;
    use serde_json::Value;

    /// A registry that does not run the developer's login shell.
    fn registry() -> LanguageServers {
        LanguageServers {
            login_path: LoginPath::fixed(std::env::var_os("PATH").unwrap()),
            ..Default::default()
        }
    }

    /// Starts `command` as the server of `root`.
    fn request(root: &Path, command: &[&str]) -> StartLanguageServerRequest {
        StartLanguageServerRequest {
            config_id: "rust_analyzer".into(),
            name: "rust-analyzer".into(),
            config_path: None,
            project_root: root.display().to_string(),
            command: command.iter().map(|part| part.to_string()).collect(),
            env: Default::default(),
            settings: Value::Null,
            settings_sections: vec!["rust-analyzer".into()],
            watch_files: false,
            watch_extensions: vec![],
            timeouts: Default::default(),
            stops: vec![],
        }
    }

    /// Two windows starting one project get one server; the limits hold.
    #[tokio::test]
    async fn starts_one_server_per_project_and_bounds_them() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let root = directory.path();
        let command = ["sleep", "300"];
        let (first, second) = tokio::join!(
            servers.start(request(root, &command)),
            servers.start(request(&root.join("."), &command))
        );
        let first = first.unwrap();
        // The same project under another spelling is still the same project.
        assert_eq!(first.id, second.unwrap().id);
        for index in 1..MAX_LIVE_SERVERS {
            let other = root.join(index.to_string());
            std::fs::create_dir(&other).unwrap();
            servers.start(request(&other, &command)).await.unwrap();
        }
        let extra = root.join("extra");
        std::fs::create_dir(&extra).unwrap();
        let refused = servers.start(request(&extra, &command)).await.unwrap_err();
        // Another server could exhaust the device's memory.
        assert_eq!(refused.kind, CommandErrorKind::Conflict);
        let handles = servers.servers().clone();
        servers.kill_all();
        for server in handles {
            // The agent's own end leaves no server behind; `sleep` ignores closed pipes.
            server
                .watch_info()
                .wait_for(|info| matches!(info.status, LanguageServerStatus::Stopped { .. }))
                .await
                .unwrap();
        }
        let refused = servers.start(request(root, &command)).await.unwrap_err();
        // A start that was under way would otherwise outlive the agent.
        assert_eq!(refused.kind, CommandErrorKind::ServiceUnavailable);
    }

    /// Killing collects the servers too, because an agent that re-executes right after could
    /// never do it. The runtime cannot help here: this thread is the only one it has.
    #[tokio::test]
    async fn kill_all_leaves_no_zombie() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let started = servers
            .start(request(directory.path(), &["sleep", "300"]))
            .await
            .unwrap();
        let leader = servers.get(started.id).unwrap().tree.unwrap().leader();
        let leader = nix::unistd::Pid::from_raw(leader);
        servers.kill_all();
        // A zombie still accepts signals; only a collected process has no id anymore.
        assert_eq!(
            nix::sys::signal::kill(leader, None),
            Err(nix::errno::Errno::ESRCH)
        );
    }

    /// A restart replaces the project's live run, and only once its program is known.
    #[tokio::test]
    async fn restart_replaces_the_live_run_of_the_project() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let root = directory.path();
        let first = servers
            .start(request(root, &["sleep", "300"]))
            .await
            .unwrap();
        let error = servers
            .restart(first.id, request(root, &["./missing"]))
            .await
            .unwrap_err();
        // A typo in the command must not cost the loaded project.
        assert_eq!(error.kind, CommandErrorKind::Conflict);
        assert!(!servers.get(first.id).unwrap().is_stopped());

        servers.stop(first.id).await;
        let second = servers
            .start(request(root, &["sleep", "300"]))
            .await
            .unwrap();
        let third = servers
            .restart(first.id, request(root, &["sleep", "301"]))
            .await
            .unwrap();
        // Answering with the running server would silently ignore the new command.
        assert_eq!(third.command[1], "301");
        // Two servers must not run for one project.
        assert!(servers.get(second.id).unwrap().is_stopped());
        servers.kill_all();
    }

    /// A start while the previous run is still ending waits for it and gets a new one.
    #[tokio::test]
    async fn start_does_not_return_a_run_that_is_ending() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let root = directory.path();
        // Not LSP, so the run fails, and ignoring SIGTERM keeps the process for a while.
        let script = "trap '' TERM; printf 'x\\r\\n\\r\\n'; while :; do sleep 300; done";
        let first = servers
            .start(request(root, &["sh", "-c", script]))
            .await
            .unwrap();
        let handle = servers.get(first.id).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !handle.is_stopping() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("output that is not LSP ends the run");
        let second = servers
            .start(request(root, &["sleep", "300"]))
            .await
            .unwrap();
        // The first run is lost to its caller within a moment.
        assert_ne!(second.id, first.id);
        assert!(handle.is_stopped());
        servers.kill_all();
    }

    /// Switching to another server of a group ends the previous one, but not for nothing.
    #[tokio::test]
    async fn rivals_end_only_for_a_server_that_exists() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let root = directory.path();
        let running = servers
            .start(request(root, &["sleep", "300"]))
            .await
            .unwrap();
        let mut rival = request(root, &["./missing"]);
        rival.config_id = "rival".into();
        rival.stops = vec![running.id];
        let error = servers.start(rival.clone()).await.unwrap_err();
        // The project it has loaded would be lost although nothing takes its place.
        assert_eq!(error.kind, CommandErrorKind::Conflict);
        assert!(!servers.get(running.id).unwrap().is_stopped());

        rival.command = vec!["sleep".into(), "300".into()];
        let started = servers.start(rival).await.unwrap();
        // Two servers of a group must not work on one project.
        assert!(servers.get(running.id).unwrap().is_stopped());
        assert!(!servers.get(started.id).unwrap().is_stopped());
        servers.kill_all();
    }

    /// The connection to the redoor server may drop while the old run ends.
    #[tokio::test]
    async fn abandoned_restart_still_starts_the_new_run() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let root = directory.path();
        // Ignoring SIGTERM keeps the process long enough to give up in between.
        let script = "trap '' TERM; while :; do sleep 300; done";
        let first = servers
            .start(request(root, &["sh", "-c", script]))
            .await
            .unwrap();
        let handle = servers.get(first.id).unwrap();
        let limit = std::time::Duration::from_secs(20);
        let stopping = tokio::time::timeout(limit, async {
            while !handle.is_stopping() {
                tokio::task::yield_now().await;
            }
        });
        tokio::select! {
            _ = servers.restart(first.id, request(root, &["sleep", "300"])) => {
                panic!("the first run cannot have ended yet")
            }
            stopping = stopping => stopping.expect("a restart stops the old run"),
        }
        let live = tokio::time::timeout(limit, async {
            loop {
                let live = servers.live(&request(root, &["sleep"]));
                if let Some(server) = live.iter().find(|server| server.info().id != first.id) {
                    return server.info();
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the project gets its server back");
        assert_eq!(live.command[1], "300");
        servers.kill_all();
    }

    /// Failures to start are listed like crashes, and only the newest are kept.
    #[tokio::test]
    async fn failed_starts_are_kept_up_to_a_limit() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let mut newest = None;
        for _ in 0..MAX_STOPPED_SERVERS + 2 {
            let info = servers
                .start(request(directory.path(), &["./missing"]))
                .await
                .unwrap();
            newest = Some(info);
        }
        let newest = newest.unwrap();
        // The user sees why nothing runs instead of a bare request error.
        assert!(matches!(
            &newest.status,
            LanguageServerStatus::Stopped { reason: LanguageServerStopReason::Failed, message, .. }
                if message.contains("./missing")
        ));
        let listed = servers.list().await.servers;
        assert_eq!(listed.len(), MAX_STOPPED_SERVERS);
        assert_eq!(listed.last().map(|info| info.id), Some(newest.id));
        // Its log explains it too, and removing it works.
        assert!(!servers.logs(newest.id, None).unwrap().lines.is_empty());
        assert!(servers.stop(newest.id).await);
        assert!(!servers.stop(newest.id).await);
    }

    /// A `PATH` with an empty or relative entry must not make the project's files commands.
    #[tokio::test]
    async fn programs_are_not_looked_up_in_the_project() {
        use std::os::unix::fs::PermissionsExt;
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let root = directory.path();
        let program = root.join("some-server");
        std::fs::write(&program, "#!/bin/sh\ntouch executed\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut start = request(root, &["some-server"]);
        start.env.insert("PATH".into(), "/usr/bin:/bin::.".into());
        let info = servers.start(start).await.unwrap();
        // The repository decides what its files do, the user which programs run.
        assert!(matches!(
            &info.status,
            LanguageServerStatus::Stopped { message, .. }
                if message.contains("some-server was not found in PATH")
        ));
        assert!(!root.join("executed").exists());
    }

    /// Requests are checked before anything runs, and secrets stay out of the log.
    #[tokio::test]
    async fn requests_are_validated() {
        let servers = registry();
        let directory = redoor_core::test_support::TempDir::create();
        let valid = request(directory.path(), &["./missing"]);
        let mut cases = vec![valid.clone(); 4];
        cases[0].project_root = "relative".into();
        cases[1].command = vec![];
        cases[2].settings = Value::from(1);
        cases[3].env.insert("A=B".into(), "x".into());
        for case in cases {
            let error = servers.start(case).await.unwrap_err();
            assert_eq!(error.kind, CommandErrorKind::InvalidInput);
        }
        let mut secret = valid;
        secret.env.insert("TOKEN".into(), "hunter2".into());
        secret.settings = serde_json::json!({"key": "hunter2"});
        let id = servers.start(secret).await.unwrap().id;
        let log = serde_json::to_string(&servers.logs(id, None).unwrap()).unwrap();
        // The name helps debugging; the value may be a credential.
        assert!(log.contains("TOKEN") && !log.contains("hunter2"));
    }
}
