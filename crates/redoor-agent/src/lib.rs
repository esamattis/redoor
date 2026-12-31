//! The Redoor agent: connects to a server over websockets and executes its commands.

pub mod args;
mod commands;
mod connection;
mod device_id;
mod errors;
mod exec;
mod language_server;
mod logs;
mod notification;
pub mod open_path;
mod ownership;
mod platform;
mod runtime;
mod server_trust;
mod terminal;
mod transfers;
mod trash;
mod ws;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use args::{AgentArgs, NotificationDelay};
use commands::ctx::AgentServices;
use language_server::registry::LanguageServers;
use redoor_core::config::RedoorConfig;
use redoor_core::identity_key_file::{self, IdentityRole};
use redoor_core::log;
use redoor_core::paths::AppPaths;
use redoor_core::runtime::RuntimeContext;
use redoor_protocol::wire::identity_key::{Fingerprint, IdentityKey};
use redoor_protocol::wire::managed::{ManagedConnect, ManagedLaunch};
use redoor_protocol::{ids::AgentId, wire::log::Level};
use runtime::{AgentExit, AgentHandle, AgentProfile, AgentRole, AgentRuntime};
use sysinfo::System;

/// Bounded runtime mailbox; awaited sends backpressure websocket ingress instead of dropping.
const AGENT_MAILBOX_CAPACITY: usize = 256;

/// Runs an agent after resolving settings with CLI > env > config file > default.
///
/// Returns a failure exit code when a relayed agent is refused or loses its server for
/// too long, so its relay restarts it, without a `process::exit`. Standalone agents never
/// end on their own.
pub async fn run(args: AgentArgs, runtime: RuntimeContext) -> Result<ExitCode> {
    let exit_on_stdin_eof = args.exit_on_stdin_eof;
    let loaded_config_path = locate_config(&args, &runtime.paths).await?;
    let file_config = match &loaded_config_path {
        Some(path) => Some(redoor_core::config::parse_config_file(path).await?),
        None => None,
    };
    let settings = AgentSettings::resolve(args, file_config.as_ref(), &runtime.paths)?;
    // Only relays start agents with `--agent-id`; the server's managed agents are daemons.
    let role = match settings.agent_id {
        Some(_) => AgentRole::Relayed { exit_on_stdin_eof },
        None => AgentRole::Standalone,
    };
    let loaded_config_path = match loaded_config_path {
        Some(path) => Some(tokio::fs::canonicalize(&path).await.unwrap_or(path)),
        None => None,
    };
    let key = identity_key(&runtime.paths).await?;
    let agent = PreparedAgent::prepare(settings, role, key, loaded_config_path, &runtime).await?;
    Ok(agent.run().await)
}

/// The agent's own identity key, created on its first start. It stays in the data directory, so
/// upgrades and restarts keep the approval.
pub async fn identity_key(paths: &AppPaths) -> Result<IdentityKey> {
    identity_key_file::load_or_create(&paths.data_dir()?, IdentityRole::Agent).await
}

/// `redoor agent fingerprint`: prints the fingerprint the web UI shows while this agent waits
/// for approval, so a user can compare the two.
pub async fn print_fingerprint(paths: &AppPaths) -> Result<()> {
    println!("{}", identity_key(paths).await?.public_key().fingerprint());
    Ok(())
}

/// `redoor agent forget-server`: drops the pinned server key after the server got a new one.
pub async fn forget_server(paths: &AppPaths) -> Result<()> {
    match server_trust::forget(&paths.data_dir()?).await? {
        Some(path) => println!(
            "Deleted '{}'. The agent trusts the next server that accepts it.",
            path.display()
        ),
        None => println!("No server is pinned in '{}'.", paths.data_dir()?.display()),
    }
    Ok(())
}

/// A managed agent's daemon, prepared up to the point where it starts connecting.
///
/// Preparing and running are separate so `redoor agent managed` can report every startup
/// failure (an unusable home, an unwritable log) to the ensure step while the daemon's
/// stderr is still the pipe to it, and only then redirect stderr into the log.
pub struct ManagedDaemon(PreparedAgent);

impl ManagedDaemon {
    /// Resolves the daemon's settings from its launch payload and initializes logging into
    /// the namespace's `agent.log`.
    ///
    /// No config file is read: the namespace belongs to the server, and a daemon must not
    /// pick up settings meant for a standalone agent of the same account. `key` is the
    /// namespace's identity key, which the caller has reported to the server.
    pub async fn prepare(
        launch: ManagedLaunch,
        key: IdentityKey,
        runtime: &RuntimeContext,
    ) -> Result<Self> {
        let role = AgentRole::ManagedDaemon {
            orphan_timeout: std::time::Duration::from_secs(launch.orphan_timeout),
            spec_hash: launch.spec_hash(),
        };
        let settings = AgentSettings::from_launch(launch, &runtime.paths)?;
        Ok(Self(
            PreparedAgent::prepare(settings, role, key, None, runtime).await?,
        ))
    }

    /// Runs the daemon until the server stops, evicts or supersedes it, or its orphan limit
    /// ends it.
    pub async fn run(self) -> ExitCode {
        self.0.run().await
    }
}

/// An agent whose settings, logging and services are ready, before its first connection.
struct PreparedAgent {
    agent: AgentRuntime,
    handle: AgentHandle,
    receiver: tokio::sync::mpsc::Receiver<runtime::AgentMsg>,
    lifecycle_receiver: tokio::sync::mpsc::UnboundedReceiver<runtime::AgentLifecycleMsg>,
    /// Kept to end the servers with the agent; everything else they need is in the services.
    language_servers: LanguageServers,
}

impl PreparedAgent {
    /// Builds the runtime from resolved settings: home, id, connection, trash, logging and
    /// services, which every role needs alike.
    async fn prepare(
        settings: AgentSettings,
        role: AgentRole,
        identity_key: IdentityKey,
        loaded_config_path: Option<PathBuf>,
        runtime: &RuntimeContext,
    ) -> Result<Self> {
        let default_directory = settings.default_directory().await?;
        let (agent_id, id_source) = settings.device_id(&runtime.paths).await?;

        let insecure_tls = settings.insecure_tls;
        let connection = connection::AgentConnection::new(
            settings.ws_address,
            settings.connect_address,
            settings.insecure_tls,
        )?;
        let trash = trash::Trash::select(settings.trash_directory.map(PathBuf::from))
            .await
            .map_err(|error| anyhow::anyhow!("Failed to initialize trash: {error}"))?;

        redoor_core::logging::init_with_options(
            Some(settings.log),
            settings.log_level,
            settings.log_format,
        )
        .await?;
        match &loaded_config_path {
            Some(path) => {
                log!(Level::Info, "Loaded agent config: path={}", path.display());
            }
            None => {
                log!(
                    Level::Info,
                    "No agent config file loaded; using CLI/env settings"
                );
            }
        }
        // Managed agents always skip verification on their localhost tunnel, which is no risk.
        if insecure_tls && std::env::var_os(redoor_core::process::MANAGED_AGENT_ENV).is_none() {
            log!(
                Level::Warning,
                "TLS certificate verification is disabled; anyone able to intercept the connection could impersonate the server"
            );
        }
        if role == AgentRole::Standalone && connection.is_unprotected() {
            log!(
                Level::Warning,
                "The server is reached without TLS; anyone on the network path can read and change the traffic, including the commands this agent runs"
            );
        }
        log!(
            Level::Info,
            "Starting agent '{}': agent_id={}, key_fingerprint={}, ws={}, home={}",
            settings.name,
            agent_id,
            identity_key.public_key().fingerprint(),
            connection.server_url(),
            default_directory
        );

        // Server- and relay-launched agents are restarted by their owner, which also keeps
        // their binary in step with that owner's version.
        let mut reexec_requests = None;
        if std::env::var_os(redoor_core::process::MANAGED_AGENT_ENV).is_none() {
            let requests = redoor_core::process::listen_for_reexec()
                .context("Failed to listen for the upgrade re-exec signal")?;
            reexec_requests = Some(requests);
        }

        let (handle, receiver, lifecycle_receiver) = AgentHandle::channel(AGENT_MAILBOX_CAPACITY);
        let data_dir = runtime.paths.data_dir()?;
        let pins_server = !matches!(role, AgentRole::ManagedDaemon { .. });
        let server_trust = server_trust::ServerTrust::new(
            settings.server_fingerprint,
            pins_server.then_some(data_dir.as_path()),
        );
        // Terminals work without `rd-open`, so a failure (such as a socket path longer than
        // the OS allows) only disables the command.
        let open_listener = match open_path::OpenListener::install(&data_dir).await {
            Ok(listener) => Some(listener),
            Err(error) => {
                log!(Level::Warning, "rd-open is unavailable: {:#}", error);
                None
            }
        };
        let services = AgentServices::new(
            trash,
            redoor_core::partials::PartialStore::new(data_dir),
            commands::systemd::Systemd::detect().await,
            loaded_config_path.as_deref(),
            open_listener.as_ref().map(open_path::OpenListener::env),
        );
        spawn_termination_handler(services.language_servers.clone());
        if let Some(requests) = reexec_requests {
            tokio::spawn(reexec_on_signal(
                requests,
                services.language_servers.clone(),
            ));
        }
        if let Some(listener) = open_listener {
            listener.serve(services.terminal_sessions.clone(), handle.clone());
        }
        services
            .start_partial_cleanup(settings.partial_max_age_days.saturating_mul(24 * 60 * 60))
            .await;
        let language_servers = services.language_servers.clone();
        let agent = AgentRuntime::new(
            AgentProfile {
                agent_id,
                id_source,
                agent_name: settings.name,
                default_directory,
                token: settings.token,
                identity_key,
                server_trust,
                ws_timeouts: runtime.ws_timeouts,
                role,
            },
            connection,
            services,
            settings
                .notification_delay_seconds
                .map(tokio::time::Duration::from_secs),
        );
        Ok(Self {
            agent,
            handle,
            receiver,
            lifecycle_receiver,
            language_servers,
        })
    }

    /// Runs the event loop and maps how it ended to the process exit status.
    async fn run(self) -> ExitCode {
        let exit = self
            .agent
            .run(self.receiver, self.lifecycle_receiver, self.handle)
            .await;
        self.language_servers.kill_all();
        match exit {
            AgentExit::Shutdown => ExitCode::SUCCESS,
            AgentExit::Failure => ExitCode::FAILURE,
        }
    }
}

/// Replaces a standalone agent with its launch binary when `redoor upgrade` asks for it.
///
/// Mirrors the agent restart command, which also re-execs at once without draining work, so
/// an upgrade interrupts running commands exactly like a restart from the UI does.
async fn reexec_on_signal(
    mut requests: tokio::signal::unix::Signal,
    language_servers: LanguageServers,
) {
    if requests.recv().await.is_some() {
        // Printed rather than logged: the log writer is asynchronous and exec would drop the
        // queued entry, while the restarted agent's startup log records the restart anyway.
        eprintln!("Re-exec signal received; restarting agent");
        language_servers.kill_all();
        redoor_core::process::reexec_current_process();
    }
}

/// How long ending the language servers may delay a requested stop. Well below the 10
/// seconds after which `redoor agent stop` gives up and the managed ensure step kills.
const TERMINATION_CLEANUP_LIMIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Ends the language servers before a signal ends the agent, because the servers do not get
/// the signal and may not notice their closed pipes.
///
/// The agent then dies of the same signal, so shells and service managers see the same
/// status as from a process without a handler: systemd counts it as a clean stop, and
/// launchd was told to stop the job. A signal the agent was started to ignore, such as with
/// `nohup`, stays ignored.
fn spawn_termination_handler(language_servers: LanguageServers) {
    use nix::sys::signal::{SigHandler, Signal, raise, signal};
    for number in [Signal::SIGTERM, Signal::SIGINT, Signal::SIGHUP] {
        if is_ignored(number) {
            continue;
        }
        let kind = tokio::signal::unix::SignalKind::from_raw(number as i32);
        let mut requests = match tokio::signal::unix::signal(kind) {
            Ok(requests) => requests,
            Err(error) => {
                log!(Level::Warning, "Failed to listen for {number}: {error}");
                continue;
            }
        };
        let language_servers = language_servers.clone();
        tokio::spawn(async move {
            if requests.recv().await.is_none() {
                return;
            }
            let cleanup = tokio::task::spawn_blocking(move || language_servers.kill_all());
            let _ = tokio::time::timeout(TERMINATION_CLEANUP_LIMIT, cleanup).await;
            // SAFETY: the default action replaces the runtime's handler, which this process
            // needs no more, and no handler of ours is installed.
            let _ = unsafe { signal(number, SigHandler::SigDfl) };
            let _ = raise(number);
        });
    }
}

/// Whether the process inherited `number` as ignored.
fn is_ignored(number: nix::sys::signal::Signal) -> bool {
    // SAFETY: a null action only reads the current one into the zeroed local, for which all
    // zeroes is a valid value.
    unsafe {
        let mut current: libc::sigaction = std::mem::zeroed();
        libc::sigaction(number as i32, std::ptr::null(), &mut current) == 0
            && current.sa_sigaction == libc::SIG_IGN
    }
}

/// Finds the TOML file this agent should read, importing it from stdin when required.
///
/// An explicit `--config` must exist unless it can be imported; the conventional path is
/// optional so fully CLI/env-configured agents need neither HOME nor a file. Shared by
/// daemon preparation (which must import before detaching closes the invoking terminal's
/// stdin) and normal startup.
pub async fn locate_config(args: &AgentArgs, paths: &AppPaths) -> Result<Option<PathBuf>> {
    let (path, explicit) = match &args.config {
        Some(path) => (PathBuf::from(path), true),
        None => match paths.default_config_path() {
            Ok(path) => (path, false),
            Err(_) => return Ok(None),
        },
    };
    let exists = tokio::fs::try_exists(&path)
        .await
        .with_context(|| format!("Failed to inspect config file '{}'", path.display()))?;
    if exists {
        return Ok(Some(path));
    }
    if !args.has_required_settings() {
        return Ok(Some(
            redoor_core::config::import_agent_config_from_stdin(&path).await?,
        ));
    }
    if explicit {
        bail!("Failed to read config file '{}'", path.display());
    }
    Ok(None)
}

/// Fully resolved agent launch settings after applying source precedence.
struct AgentSettings {
    /// Canonical agent endpoint URL after normalizing the operator-supplied server address.
    ws_address: String,
    /// Optional physical endpoint used when a tunnel differs from the logical server URL.
    connect_address: Option<connection::ConnectAddress>,
    /// Skips server certificate verification, for self-signed servers.
    insecure_tls: bool,
    /// Fingerprint the server's identity key must have; the pinned server decides otherwise.
    server_fingerprint: Option<Fingerprint>,
    /// Registration name; the hostname when nothing else is configured.
    name: String,
    /// Device id from `--agent-id`; `None` for standalone agents, which use their id file.
    agent_id: Option<AgentId>,
    /// Shared registration secret.
    token: String,
    /// Directory the UI opens first; the account home when unset.
    home: Option<String>,
    /// Optional exact root used instead of platform trash-location discovery.
    trash_directory: Option<String>,
    /// Size-bounded log file; always set because agents default to a persistent log.
    log: redoor_core::rotating_log::LogFileSpec,
    /// Effective startup threshold resolved before logger initialization.
    log_level: Level,
    /// Effective process output format resolved before logger initialization.
    log_format: redoor_core::logging::LogFormat,
    /// Non-negative delay selected on the command line, or `None` when explicitly disabled.
    notification_delay_seconds: Option<u64>,
    /// Controls durable interrupted-output retention independently of transfer activity.
    partial_max_age_days: u64,
}

impl AgentSettings {
    /// Applies CLI > env > config file > default for every agent setting.
    ///
    /// Clap already merged CLI and env into `args`. The agent name defaults to the
    /// machine hostname while `server` and `token` remain required.
    fn resolve(args: AgentArgs, file: Option<&RedoorConfig>, paths: &AppPaths) -> Result<Self> {
        let agent_section = file
            .and_then(|config| config.agent.clone())
            .unwrap_or_default();

        let server = first_non_empty([args.server, agent_section.server]).context(
            "agent server is required; set it via CLI, REDOOR_AGENT_WS, or [agent].server",
        )?;
        let ws_address = redoor_core::server_address::ServerAddress::parse_with_warning(&server)
            .map_err(|error| anyhow::anyhow!("invalid agent server address: {error}"))?
            .websocket_url();

        let name = first_non_empty([args.name, agent_section.name])
            .or_else(System::host_name)
            .context("agent name is not configured and the computer hostname is unavailable")?;
        // The server would reject the `hello` anyway; failing here explains it at the source.
        redoor_protocol::ids::validate_device_name(&name)?;
        let agent_id = args
            .agent_id
            .as_deref()
            .map(AgentId::parse)
            .transpose()
            .context("invalid --agent-id")?;

        let token = first_non_empty([
            args.token,
            file.and_then(|config| config.agent_token.clone()),
        ])
        .context(
            "agent token is required; set it via --token, REDOOR_AGENT_TOKEN, or top-level agent_token",
        )?;

        let server_fingerprint = match first_non_empty([args.server_fingerprint]) {
            Some(value) => Some(
                value
                    .parse()
                    .map_err(anyhow::Error::msg)
                    .context("invalid server fingerprint")?,
            ),
            None => agent_section.server_fingerprint,
        };

        let home = first_non_empty([
            args.home,
            std::env::var("REDOOR_AGENT_DIR").ok(),
            agent_section.home,
        ]);
        let notification_delay_seconds =
            match args.notification.unwrap_or(NotificationDelay::Seconds(5)) {
                NotificationDelay::Off => None,
                NotificationDelay::Seconds(seconds) => Some(seconds),
            };
        let log = match first_non_empty([args.log, agent_section.log]) {
            Some(path) => path,
            None => paths.process_log_path(redoor_core::process::ProcessSlot::Agent)?,
        };
        let log_level = redoor_core::logging::resolve_initial_level(
            args.log_level,
            "REDOOR_AGENT_LOG_LEVEL",
            agent_section.log_level,
        )?;
        let log_format = redoor_core::logging::resolve_initial_format(
            args.log_format,
            "REDOOR_AGENT_LOG_FORMAT",
            agent_section.log_format,
        )?;

        Ok(Self {
            ws_address,
            connect_address: args.connect_address.map(connection::ConnectAddress::Tcp),
            // A bool flag cannot say "false", so either source turning it on wins.
            insecure_tls: args.insecure_tls || agent_section.insecure_tls,
            server_fingerprint,
            name,
            agent_id,
            token,
            home,
            trash_directory: first_non_empty([args.trash_directory]),
            log: redoor_core::rotating_log::LogFileSpec::new(log, agent_section.log_max_size),
            log_level,
            log_format,
            notification_delay_seconds,
            partial_max_age_days: agent_section.partial_max_age_days.unwrap_or(7),
        })
    }

    /// Takes every setting of a managed daemon from its launch payload.
    ///
    /// The log is the namespace's `agent.log`, the level and format the defaults (the
    /// level's environment variable still applies, for debugging a device by hand).
    fn from_launch(launch: ManagedLaunch, paths: &AppPaths) -> Result<Self> {
        // The server would reject the `hello` anyway; failing here explains it at the source.
        redoor_protocol::ids::validate_device_name(&launch.name)?;
        let agent_id = AgentId::parse(launch.agent_id.as_str()).context("invalid agent id")?;
        let connect_address = match launch.connect {
            ManagedConnect::Unix(path) => connection::ConnectAddress::Unix(PathBuf::from(path)),
            ManagedConnect::Tcp(address) => connection::ConnectAddress::Tcp(address),
        };
        Ok(Self {
            ws_address: launch.server_url,
            connect_address: Some(connect_address),
            insecure_tls: launch.insecure_tls,
            server_fingerprint: Some(launch.server_key.fingerprint()),
            name: launch.name,
            agent_id: Some(agent_id),
            token: launch.token,
            home: launch
                .home
                .map(|home| expand_home_prefix(&home, redoor_core::paths::home().ok())),
            trash_directory: None,
            log: redoor_core::rotating_log::LogFileSpec::new(
                paths.process_log_path(redoor_core::process::ProcessSlot::Agent)?,
                None,
            ),
            log_level: redoor_core::logging::resolve_initial_level(
                None,
                "REDOOR_AGENT_LOG_LEVEL",
                None,
            )?,
            log_format: redoor_core::logging::resolve_initial_format(
                None,
                "REDOOR_AGENT_LOG_FORMAT",
                None,
            )?,
            notification_delay_seconds: Some(5),
            partial_max_age_days: 7,
        })
    }

    /// Returns the managed id from `--agent-id`, or the standalone agent's remembered id,
    /// together with where it came from so the runtime knows how to react to an id conflict.
    async fn device_id(&self, paths: &AppPaths) -> Result<(AgentId, device_id::DeviceIdSource)> {
        match &self.agent_id {
            Some(agent_id) => Ok((agent_id.clone(), device_id::DeviceIdSource::Assigned)),
            None => {
                let file = device_id::DeviceIdFile::in_data_dir(&paths.data_dir()?);
                let agent_id = file.load_or_create().await?;
                Ok((
                    agent_id,
                    device_id::DeviceIdSource::File(file.path().to_path_buf()),
                ))
            }
        }
    }

    /// Canonicalizes the UI home directory and insists it is a UTF-8 directory.
    async fn default_directory(&self) -> Result<String> {
        let configured = match &self.home {
            Some(home) => PathBuf::from(home),
            None => {
                redoor_core::paths::home().context("pass --home with the agent home directory")?
            }
        };
        let canonical = tokio::fs::canonicalize(&configured)
            .await
            .with_context(|| {
                format!(
                    "Failed to resolve agent default directory '{}'",
                    configured.display()
                )
            })?;
        if !tokio::fs::metadata(&canonical).await?.is_dir() {
            bail!(
                "Agent default directory is not a directory: {}",
                configured.display()
            );
        }
        path_to_utf8(&canonical)
    }
}

/// Expands the home-relative prefixes operators use in a managed agent's `home`
/// (`~`, `$HOME`, `${HOME}`, `${XDG_DATA_HOME:-$HOME/.local/share}`) against this device's
/// home, as the SSH launch script used to do in the remote shell. Everything else stays
/// literal, so a configured path can never run a command.
fn expand_home_prefix(path: &str, home: Option<PathBuf>) -> String {
    let Some(home) = home else {
        return path.to_string();
    };
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"));
    let prefixes = [
        ("${XDG_DATA_HOME:-$HOME/.local/share}", data_home),
        ("${HOME}", home.clone()),
        ("$HOME", home.clone()),
        ("~", home),
    ];
    for (prefix, expanded) in prefixes {
        let Some(rest) = path.strip_prefix(prefix) else {
            continue;
        };
        if rest.is_empty() {
            return expanded.display().to_string();
        }
        if let Some(rest) = rest.strip_prefix('/') {
            return expanded.join(rest).display().to_string();
        }
    }
    path.to_string()
}

/// Converts a path for the wire protocol, which carries directories as UTF-8 strings.
fn path_to_utf8(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_string)
        .context("Agent default directory is not valid UTF-8")
}

/// Returns the first non-empty string across precedence tiers.
fn first_non_empty<I>(values: I) -> Option<String>
where
    I: IntoIterator<Item = Option<String>>,
{
    values.into_iter().flatten().find(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    /// Wraps the flattened agent flags so tests can parse them like the real CLI.
    #[derive(Parser)]
    struct TestCli {
        #[command(flatten)]
        args: AgentArgs,
    }

    /// Parses agent flags exactly as `redoor agent` would.
    fn args(argv: &[&str]) -> AgentArgs {
        TestCli::try_parse_from(std::iter::once("agent").chain(argv.iter().copied()))
            .expect("test arguments should parse")
            .args
    }

    /// Parses a config fixture through the real file parser.
    fn config(content: &str) -> RedoorConfig {
        let directory = redoor_core::test_support::TempDir::create();
        let path = directory.path().join("config.toml");
        std::fs::write(&path, content).expect("fixture should be writable");
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(redoor_core::config::parse_config_file(&path))
            .expect("fixture should parse")
    }

    /// CLI values win over the file, and the file fills whatever the CLI left out.
    #[test]
    fn cli_overrides_file_and_file_fills_gaps() {
        let file = config(
            r#"agent_token = "file-token"
[agent]
server = "http://file.example:4000"
name = "file-name"
log = "/tmp/file.log"
"#,
        );
        let paths = AppPaths::for_home("redoor", "/home/test");
        let settings = AgentSettings::resolve(
            args(&["http://cli.example:5000", "--name", "cli-name"]),
            Some(&file),
            &paths,
        )
        .expect("settings should resolve");
        // Explicit CLI values must override the shared TOML.
        assert_eq!(settings.ws_address, "ws://cli.example:5000/api/v1/agent/ws");
        assert_eq!(settings.name, "cli-name");
        // Values absent on the CLI come from the file rather than defaults.
        assert_eq!(settings.token, "file-token");
        assert_eq!(settings.log.path, std::path::Path::new("/tmp/file.log"));
    }

    /// The fingerprint from the command line wins over the file, and a mistyped one is an error
    /// instead of a fallback to trusting the first server.
    #[test]
    fn server_fingerprint_comes_from_cli_before_file() {
        let fingerprint = |seed: u8| {
            IdentityKey::from_seed(&[seed; 32])
                .public_key()
                .fingerprint()
        };
        let file = config(&format!(
            r#"agent_token = "t"
[agent]
server = "http://file.example:4000"
server_fingerprint = "{}"
"#,
            fingerprint(1)
        ));
        let paths = AppPaths::for_home("redoor", "/home/test");
        let resolve = |argv: &[&str]| AgentSettings::resolve(args(argv), Some(&file), &paths);
        // The file's value applies when nothing overrides it.
        let settings = resolve(&[]).expect("settings should resolve");
        assert_eq!(settings.server_fingerprint, Some(fingerprint(1)));
        let other = fingerprint(2);
        let settings = resolve(&["--server-fingerprint", other.as_str()]).expect("settings");
        assert_eq!(settings.server_fingerprint, Some(other));
        // Ignoring the bad value would silently weaken the check.
        assert!(resolve(&["--server-fingerprint", "SHA256:short"]).is_err());
    }

    /// Without any server source the error names every place it can be configured.
    #[test]
    fn missing_server_lists_all_sources() {
        let paths = AppPaths::for_home("redoor", "/home/test");
        let error = AgentSettings::resolve(args(&["--token", "t"]), None, &paths)
            .err()
            .expect("a server is required")
            .to_string();
        // Operators must learn the CLI, env and TOML spellings from one message.
        assert!(
            error.contains("REDOOR_AGENT_WS") && error.contains("[agent].server"),
            "{error}"
        );
    }

    /// A managed agent's configured home may be relative to the device's home, which only
    /// the daemon knows.
    #[test]
    fn managed_home_expands_home_prefixes_only() {
        let home = Some(PathBuf::from("/home/user"));
        // The prefixes operators already use keep working without a remote shell.
        assert_eq!(expand_home_prefix("~", home.clone()), "/home/user");
        assert_eq!(
            expand_home_prefix("~/code", home.clone()),
            "/home/user/code"
        );
        assert_eq!(
            expand_home_prefix("$HOME/code", home.clone()),
            "/home/user/code"
        );
        assert_eq!(
            expand_home_prefix("${HOME}/code", home.clone()),
            "/home/user/code"
        );
        // `~user` and `$HOMEDIR` are not the prefix and stay literal.
        assert_eq!(
            expand_home_prefix("~other/code", home.clone()),
            "~other/code"
        );
        assert_eq!(expand_home_prefix("$HOMEDIR", home.clone()), "$HOMEDIR");
        // Absolute paths are used as they are.
        assert_eq!(expand_home_prefix("/srv/data", home), "/srv/data");
    }

    /// Without a configured log the agent writes to the namespace's default agent log.
    #[test]
    fn log_defaults_to_the_application_log_directory() {
        let paths = AppPaths::for_home("redoor-dev", "/home/test");
        let settings =
            AgentSettings::resolve(args(&["http://localhost:1", "--token", "t"]), None, &paths)
                .expect("settings should resolve");
        // A persistent log keeps standalone agents diagnosable after detaching.
        assert_eq!(
            settings.log.path,
            std::path::Path::new("/home/test/.local/share/redoor-dev/agent.log")
        );
        // Without a configured limit the log is bounded by the shared default.
        assert_eq!(
            settings.log.max_bytes,
            redoor_core::rotating_log::DEFAULT_LOG_MAX_BYTES
        );
    }
}
