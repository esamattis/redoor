//! Server process startup: resolves configuration, builds shared state, and serves HTTP.
//!
//! Split into three steps so each can be reasoned about (and tested) on its own:
//! [`ServerConfig::resolve`] is a pure precedence function (CLI > env > file > default),
//! [`ServerRuntime::build`] performs the fallible side effects (logging, credential
//! storage, actors, listener, managed inventory), and [`ServerRuntime::serve_until_restart`]
//! runs until the restart route or the `redoor upgrade` signal asks for a re-exec, or until
//! the desktop app quits.

use std::future::IntoFuture;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use anyhow::{Context, Result};
use axum::serve::ListenerExt;

use crate::actors::router::spawn_router;
use crate::desktop_shell::{ShellChannel, TerminationSignals};
use crate::http::auth::AuthState;
use crate::http::desktop::{self, DesktopMode};
use crate::http::restart::{ServerStop, StopReason};
use crate::http::routes::build_app;
use crate::http::state::{CoordinatorArgs, ServerState};
use crate::http::watchdog::{ManagedLauncher, OrphanTimeouts};
use crate::one_time_token_registry::OneTimeTokenRegistry;
use crate::watchdog::WatchdogRegistry;
use redoor_core::config::{AgentConfig, LocalServerEndpoint, RedoorConfig, ServerTls};
use redoor_core::identity_key_file::{self, IdentityRole};
use redoor_core::log;
use redoor_core::logging::LogFormat;
use redoor_core::paths::AppPaths;
use redoor_core::process::ProcessSlot;
use redoor_core::runtime::RuntimeContext;
use redoor_protocol::wire::log::Level;

/// Listener port used when neither CLI, env nor `[server].port` choose one.
const DEFAULT_PORT: u16 = 7666;
/// Listener address used when neither CLI nor `[server].bind` choose one.
const DEFAULT_BIND: &str = "127.0.0.1";
/// Role-specific environment variable for the initial log threshold.
const LOG_LEVEL_ENV: &str = "REDOOR_SERVER_LOG_LEVEL";
/// Role-specific environment variable for the process output format.
const LOG_FORMAT_ENV: &str = "REDOOR_SERVER_LOG_FORMAT";

/// Keeps processes of the same OS user from reading this process's memory.
///
/// The server holds file keys of encrypted files while a request decrypts, and local managed agents run
/// as the server's user, so without this an agent (or anything else running as that user)
/// could read keys from `/proc/<pid>/mem` or attach a debugger. Non-dumpable processes are
/// only accessible to root. Linux and Termux only: macOS's equivalent (`PT_DENY_ATTACH`)
/// also blocks crash reporting and is not used.
fn deny_same_user_memory_access() {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        // SAFETY: PR_SET_DUMPABLE takes plain integer arguments and touches no memory.
        let result = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
        if result != 0 {
            redoor_core::log_failure!(
                redoor_protocol::wire::log::Level::Warning,
                "Failed to make the server non-dumpable: {}",
                std::io::Error::last_os_error()
            );
        }
    }
}

/// Exit code that asks the desktop app to start the server again (`EX_TEMPFAIL`).
const DESKTOP_RESTART_EXIT_CODE: u8 = 75;

/// How long a restart waits for open requests before it re-executes regardless.
const SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// Starts the long-lived server using the established flat startup arguments.
///
/// Only returns on startup failure; a successful run ends in a re-exec of this binary so
/// a restart re-reads `config.toml` from scratch.
pub async fn run_server(args: CoordinatorArgs, runtime: RuntimeContext) -> Result<ExitCode> {
    deny_same_user_memory_access();
    if args.desktop {
        return run_desktop_server(&args, runtime).await;
    }
    let location = ConfigLocation::find_or_bootstrap(args.config.clone(), &runtime.paths).await?;
    let file = redoor_core::config::parse_config_file(&location.path).await?;
    let was_created = location.created.is_some();
    let config = ServerConfig::resolve(
        &args,
        &ServerEnvironment::from_process(),
        file,
        location.path,
        location.created,
        &runtime.paths,
    )?;
    let server = ServerRuntime::build(config, runtime).await?;
    if was_created {
        server.open_first_run_login();
    }
    server.serve_until_restart().await?;
    // Only reached after restart. Replace this process with the same binary and
    // arguments so startup re-reads config.toml.
    redoor_core::process::reexec_current_process();
}

/// Runs the server as the desktop app's sidecar (see [`crate::http::desktop`]).
///
/// Returns when the app quits or wants a restart. A restart is left to the app, which starts
/// a server on [`DESKTOP_RESTART_EXIT_CODE`]: after a re-exec the new process could not tell
/// what of the control channel the old one had already read.
async fn run_desktop_server(args: &CoordinatorArgs, runtime: RuntimeContext) -> Result<ExitCode> {
    let channel = ShellChannel::take_over_stdio()?;
    let signals = TerminationSignals::listen().context("Failed to listen for signals")?;
    let config =
        ServerConfig::for_desktop(args, &ServerEnvironment::from_process(), &runtime.paths)?;
    let server = ServerRuntime::build(config, runtime).await?;
    let desktop = server
        .state
        .desktop
        .clone()
        .context("The server was not built for the desktop app")?;
    tokio::spawn(signals.run(server.state.stop.clone()));
    tokio::spawn(channel.run(desktop, server.state.stop.clone()));
    Ok(match server.serve_until_restart().await? {
        StopReason::Restart => ExitCode::from(DESKTOP_RESTART_EXIT_CODE),
        StopReason::Shutdown => ExitCode::SUCCESS,
    })
}

/// Where the server's TOML lives and whether this start created it.
struct ConfigLocation {
    /// Canonical path, also shown in the UI and re-validated before restarts.
    path: PathBuf,
    /// Present on the first run that wrote the starter config (enables the browser demo and
    /// starter user workspace bootstrap).
    created: Option<redoor_core::config::CreatedDefaultConfig>,
}

impl ConfigLocation {
    /// Uses `--config` as given, or bootstraps the conventional path on first run.
    async fn find_or_bootstrap(explicit: Option<String>, paths: &AppPaths) -> Result<Self> {
        let (path, created) = match explicit {
            Some(path) => (PathBuf::from(path), None),
            None => {
                let path = paths.default_config_path()?;
                let created = redoor_core::config::create_default_config_if_missing(&path)
                    .await
                    .with_context(|| {
                        format!("Failed to create default config '{}'", path.display())
                    })?;
                (path, created)
            }
        };
        let path = tokio::fs::canonicalize(&path)
            .await
            .with_context(|| format!("Failed to resolve config file '{}'", path.display()))?;
        Ok(Self { path, created })
    }
}

/// Shows the generated secrets exactly once; they are not logged or retrievable later.
fn print_bootstrap_secrets(
    path: &std::path::Path,
    created: &redoor_core::config::CreatedDefaultConfig,
    agent_token: &str,
) {
    eprintln!(
        "Created default config '{}'.
  username: {}
  password: {}
  agent_token: {}
Store these secrets securely; they will not be shown again.",
        path.display(),
        created.username,
        created.password,
        agent_token
    );
}

/// Environment values the server reads itself (clap already merges `REDOOR_PORT` etc.).
///
/// Captured once so [`ServerConfig::resolve`] stays a pure function of its inputs.
#[derive(Default)]
struct ServerEnvironment {
    /// Raw `REDOOR_SERVER_LOG_LEVEL`.
    log_level: Option<String>,
    /// Raw `REDOOR_SERVER_LOG_FORMAT`.
    log_format: Option<String>,
    /// `REDOOR_DESKTOP_USER` when it is set and not empty.
    desktop_user: Option<String>,
}

impl ServerEnvironment {
    /// Reads the server's own variables from the process environment.
    fn from_process() -> Self {
        Self {
            log_level: std::env::var(LOG_LEVEL_ENV).ok(),
            log_format: std::env::var(LOG_FORMAT_ENV).ok(),
            desktop_user: std::env::var(desktop::DESKTOP_USER_ENV)
                .ok()
                .filter(|user| !user.is_empty()),
        }
    }
}

/// Server settings after applying CLI > env > config file > default precedence.
struct ServerConfig {
    /// Canonical config path, shown in the UI and re-validated by the restart route; `None`
    /// in desktop mode, which has no config file.
    config_path: Option<PathBuf>,
    /// The workspace user of desktop mode; `None` for an ordinary server.
    desktop_user: Option<String>,
    /// Listener port; 0 in desktop mode without an explicit port, which
    /// [`desktop::bind_loopback`] then chooses.
    port: u16,
    /// Listener address.
    bind: String,
    /// Persistent server log file.
    log: String,
    /// Size limit of the server log and of managed agents' forwarded logs; `None` uses
    /// the default limit.
    log_max_size: Option<u64>,
    /// Initial log threshold.
    log_level: Level,
    /// Process output format.
    log_format: LogFormat,
    /// Whether session cookies require HTTPS; always true with built-in TLS.
    cookie_secure: bool,
    /// Built-in HTTPS certificate source; `None` serves plain HTTP.
    tls: Option<ServerTls>,
    /// Optional OpenID Connect sign-in.
    oidc: Option<redoor_core::config::OidcConfig>,
    /// Browser origins allowed to call MCP.
    mcp_allowed_origins: Vec<String>,
    /// Whether `config.toml` still lists `[[agents]]`, so startup can say they are ignored.
    has_legacy_agents: bool,
    /// Present on the first run that created the starter `config.toml`.
    bootstrapped: Option<redoor_core::config::CreatedDefaultConfig>,
    /// Orphan limits passed to managed daemons.
    orphan_timeouts: OrphanTimeouts,
}

impl ServerConfig {
    /// Applies CLI > env > config file > default without touching the process environment.
    ///
    /// Clap already merged CLI and env for the flags that have an env variable, so for
    /// those the file is simply the next fallback.
    fn resolve(
        args: &CoordinatorArgs,
        env: &ServerEnvironment,
        file: RedoorConfig,
        config_path: PathBuf,
        bootstrapped: Option<redoor_core::config::CreatedDefaultConfig>,
        paths: &AppPaths,
    ) -> Result<Self> {
        let server = redoor_core::config::require_server_section(&file)?.clone();
        let log = match args.log.clone().or(server.log) {
            Some(log) => log,
            None => paths.process_log_path(ProcessSlot::Server)?,
        };
        let log_level = redoor_core::logging::resolve_level_sources(
            args.log_level,
            LOG_LEVEL_ENV,
            env.log_level.as_deref(),
            server.log_level,
        )?;
        let log_format = redoor_core::logging::resolve_format_sources(
            args.log_format,
            LOG_FORMAT_ENV,
            env.log_format.as_deref(),
            server.log_format,
        )?;
        Ok(Self {
            config_path: Some(config_path),
            desktop_user: None,
            port: args.port.or(server.port).unwrap_or(DEFAULT_PORT),
            bind: args
                .bind
                .clone()
                .or(server.bind)
                .unwrap_or_else(|| DEFAULT_BIND.to_string()),
            log,
            log_max_size: server.log_max_size,
            log_level,
            log_format,
            // Browsers only reach a TLS listener over HTTPS, so the cookie never needs plain HTTP.
            cookie_secure: server.cookie_secure || server.tls.is_some(),
            tls: server.tls,
            oidc: server.oidc,
            mcp_allowed_origins: server.mcp_allowed_origins,
            has_legacy_agents: !file.agents.is_empty(),
            bootstrapped,
            orphan_timeouts: OrphanTimeouts::uniform(
                args.managed_orphan_timeout
                    .unwrap_or(crate::http::watchdog::DEFAULT_ORPHAN_TIMEOUT),
            ),
        })
    }

    /// Settings of desktop mode: CLI > env > default, never a config file, and always plain
    /// HTTP on loopback.
    fn for_desktop(
        args: &CoordinatorArgs,
        env: &ServerEnvironment,
        paths: &AppPaths,
    ) -> Result<Self> {
        Ok(Self {
            config_path: None,
            desktop_user: Some(
                env.desktop_user
                    .clone()
                    .unwrap_or_else(|| desktop::DEFAULT_DESKTOP_USER.to_string()),
            ),
            port: args.port.unwrap_or(0),
            bind: desktop::LOOPBACK.to_string(),
            log: match args.log.clone() {
                Some(log) => log,
                None => paths.process_log_path(ProcessSlot::Server)?,
            },
            log_max_size: None,
            log_level: redoor_core::logging::resolve_level_sources(
                args.log_level,
                LOG_LEVEL_ENV,
                env.log_level.as_deref(),
                None,
            )?,
            log_format: redoor_core::logging::resolve_format_sources(
                args.log_format,
                LOG_FORMAT_ENV,
                env.log_format.as_deref(),
                None,
            )?,
            cookie_secure: false,
            tls: None,
            oidc: None,
            mcp_allowed_origins: Vec::new(),
            has_legacy_agents: false,
            bootstrapped: None,
            orphan_timeouts: match args.managed_orphan_timeout {
                Some(limit) => OrphanTimeouts::uniform(limit),
                None => OrphanTimeouts {
                    local: desktop::LOCAL_ORPHAN_TIMEOUT,
                    ssh: crate::http::watchdog::DEFAULT_ORPHAN_TIMEOUT,
                },
            },
        })
    }

    /// `bind:port` as passed to the listener and printed for operators.
    fn listen_address(&self) -> String {
        format!("{}:{}", self.bind, self.port)
    }
}

/// Warns when the server runs as a system service whose restart would kill managed agent
/// daemons.
///
/// A system service running as `redoor` may not create the transient scopes that take local
/// daemons out of its cgroup, so only `KillMode=process` keeps them alive across a restart.
/// Units installed before managed daemons existed lack it, and the server cannot rewrite a
/// system unit itself.
async fn warn_if_restart_kills_managed_daemons() {
    let Ok(cgroups) = tokio::fs::read_to_string("/proc/self/cgroup").await else {
        return;
    };
    let Some(path) = cgroups.lines().find_map(|line| line.strip_prefix("0::")) else {
        return;
    };
    let unit = path.trim().rsplit('/').next().unwrap_or_default();
    // User services can create scopes of their own manager, so they need nothing.
    if !unit.ends_with(".service") || path.contains("/user@") {
        return;
    }
    let Ok(output) = tokio::process::Command::new("systemctl")
        .args(["show", "--property=KillMode", "--value", unit])
        .output()
        .await
    else {
        return;
    };
    if String::from_utf8_lossy(&output.stdout).trim() == "control-group" {
        log!(
            Level::Warning,
            "The {unit} unit stops every process of its cgroup, so restarting it ends the local managed agents and their terminals; run `redoor server systemd install` again to update the unit"
        );
    }
}

/// A fully initialized server whose listener is bound and inventory registered.
struct ServerRuntime {
    /// Router of the HTTP application.
    app: axum::Router,
    /// Bound listener; held so the port is ours before managed agents are told about it.
    listener: crate::tls::ServerListener,
    /// Tells when and why to stop serving, and holds the devices to let go of then.
    state: ServerState,
    /// Printed address, also used for the first-run login URL.
    bind: String,
    /// Listener port, also used for the first-run login URL.
    port: u16,
    /// Whether the listener serves HTTPS, for the first-run login URL.
    tls: bool,
}

impl ServerRuntime {
    /// Initializes logging, credential stores, actors and the listener, then registers inventory.
    async fn build(mut config: ServerConfig, runtime: RuntimeContext) -> Result<Self> {
        redoor_core::logging::init_with_options(
            Some(redoor_core::rotating_log::LogFileSpec::new(
                &config.log,
                config.log_max_size,
            )),
            config.log_level,
            config.log_format,
        )
        .await?;
        match &config.config_path {
            Some(path) => log!(Level::Info, "Loaded server config: path={}", path.display()),
            None => log!(Level::Info, "Running without a config file"),
        }

        let data_dir = runtime.paths.data_dir()?;
        // Bound this early because only the listener knows the port everything below needs.
        let desktop_listener = match &config.desktop_user {
            Some(_) => Some(desktop::bind_loopback(config.port, &data_dir).await?),
            None => None,
        };
        if let Some(listener) = &desktop_listener {
            config.port = listener.local_addr()?.port();
        }
        let address = config.listen_address();
        // A damaged key fails startup: with a new one every agent would refuse this server.
        let identity_key =
            Arc::new(identity_key_file::load_or_create(&data_dir, IdentityRole::Server).await?);
        log!(
            Level::Info,
            "Server identity key: fingerprint={}",
            identity_key.public_key().fingerprint()
        );
        // Loaded before anything else listens or spawns, so a bad certificate fails startup
        // instead of leaving a server agents cannot reach.
        let tls_acceptor = match &config.tls {
            Some(tls) => Some(Self::tls_acceptor(tls, &data_dir, &config.bind).await?),
            None => None,
        };
        let server_endpoint = LocalServerEndpoint {
            port: config.port,
            tls: tls_acceptor.is_some(),
        };
        let auth = match &config.config_path {
            Some(path) => {
                AuthState::new(
                    path.clone(),
                    config.oidc.as_ref(),
                    config.cookie_secure,
                    &data_dir,
                )
                .await
            }
            None => AuthState::for_desktop(&data_dir).await,
        }
        .context("Failed to initialize authentication")?;
        let oidc = config
            .oidc
            .map(|oidc| {
                log!(
                    Level::Info,
                    "OIDC sign-in enabled: issuer={}, client_id={}",
                    oidc.issuer,
                    oidc.client_id
                );
                crate::http::oidc::OidcClient::new(oidc).map(Arc::new)
            })
            .transpose()
            .context("Failed to initialize OIDC sign-in")?;

        crate::workspaces::ensure_layout_version(&runtime.paths).await?;
        if let Some(path) = &config.config_path
            && config.has_legacy_agents
        {
            log!(
                Level::Warning,
                "Ignoring [[agents]] entries in '{}': devices are stored per user and added in the UI",
                path.display()
            );
        }

        let accounts = crate::workspaces::UserAccountStore::load_all(runtime.paths.clone())
            .await
            .context("Failed to load user accounts")?;
        let user_agents = crate::workspaces::UserAgentsStore::new(runtime.paths.clone());

        let desktop = match &config.desktop_user {
            Some(user) => {
                desktop::check_user(user, &accounts).await?;
                let built_in =
                    desktop::ensure_built_in_device(user, &accounts, &user_agents).await?;
                Some(Arc::new(DesktopMode::new(built_in, config.port)))
            }
            None => None,
        };

        if let (Some(path), Some(created)) = (&config.config_path, &config.bootstrapped) {
            let agent_token = match accounts.existing_agent_token(&created.username).await {
                Some(existing) => existing,
                None => {
                    let token = redoor_core::config::generate_agent_token()?;
                    accounts
                        .set_account_token(&created.username, token.clone())
                        .await
                        .context("Failed to initialize starter user account")?;
                    let starter_local = AgentConfig::Local(redoor_core::config::LocalAgentConfig {
                        id: Some(redoor_protocol::ids::AgentId::generate()),
                        name: Some("local".to_string()),
                        home: None,
                        terminal_env: std::collections::BTreeMap::new(),
                    });
                    user_agents
                        .write_all(&created.username, vec![starter_local])
                        .await
                        .context("Failed to initialize starter local agent")?;
                    token
                }
            };
            print_bootstrap_secrets(path, created, &agent_token);
        }

        let usernames = accounts.usernames().await;
        let tokens = crate::http::tokens::TokenStore::load_all(runtime.paths.clone(), &usernames)
            .await
            .context("Failed to load access tokens")?;
        let mcp =
            crate::http::mcp::McpState::new(tokens.clone(), config.mcp_allowed_origins, &data_dir)
                .await
                .context("Failed to initialize MCP operation storage")?;

        let (router, _router_task) = spawn_router();
        // Built before the listener so the registry exists when the first WebSocket connects.
        let watchdogs = WatchdogRegistry::default();
        let binaries = crate::binaries::BinaryCache::new(runtime.paths.clone());
        let ssh_authorized_keys_lock = Arc::new(tokio::sync::Mutex::new(()));
        let held_ssh_keys = crate::ssh::held_keys::HeldSshKeys::default();
        let launcher = ManagedLauncher::new(
            server_endpoint,
            identity_key.public_key(),
            accounts.clone(),
            runtime.paths.clone(),
            ssh_authorized_keys_lock.clone(),
            crate::ssh::ProvisionContext {
                app_name: runtime.paths.app_name().to_string(),
                binaries: binaries.clone(),
                ssh_keys: None,
                held_ssh_keys: held_ssh_keys.clone(),
                log_max_size: config.log_max_size,
                // Empty until the first SSH provision, so servers that never provision a
                // device never hash the debug build.
                local_build: Default::default(),
            },
            config.orphan_timeouts,
        );

        // Caught from now on, so `redoor upgrade` restarts the server instead of killing it.
        let reexec_requests = redoor_core::process::listen_for_reexec()
            .context("Failed to listen for the upgrade re-exec signal")?;
        let transfer_service = crate::http::services::transfer::TransferService::new(
            router.clone(),
            runtime.paths.data_dir()?,
        );
        let vault = crate::vault::VaultStore::new(runtime.paths.clone());
        let vault_devices = crate::vault::devices::VaultDeviceStore::default();
        vault_devices.spawn_prune_task(auth.clone());
        let terminals = crate::terminals::registry::TerminalRegistry::new(
            crate::http::agent_client::AgentClient::new(router.clone()),
            crate::terminals::TerminalsChangedNotifier::new(router.clone()),
        );
        // A desktop app sharing an installed server's data serves one user, so the devices of
        // the others stay as that server left them.
        let served_users = match &config.desktop_user {
            Some(user) => std::slice::from_ref(user),
            None => usernames.as_slice(),
        };
        let all_user_agents = user_agents
            .load_all(served_users)
            .await
            .context("Failed to load per-user managed devices")?;
        let agent_approvals =
            crate::agent_approvals::AgentApprovals::new(runtime.paths.clone(), router.clone());
        agent_approvals.spawn_expiry_task();
        let state = ServerState {
            identity_key,
            agent_approvals,
            vault,
            vault_devices,
            runtime,
            binaries,
            launcher: launcher.clone(),
            router_ref: router.clone(),
            agents: crate::http::agent_client::AgentClient::new(router.clone()),
            terminals,
            transfers: transfer_service,
            watchdog_registry: watchdogs.clone(),
            one_time_token_registry: OneTimeTokenRegistry::new(),
            upload_requests: crate::http::upload_requests::UploadRequests::default(),
            protocol_mismatches: crate::protocol_mismatches::ProtocolMismatches::default(),
            auth,
            accounts,
            user_agents,
            oidc,
            tokens,
            cli_logins: Default::default(),
            mcp,
            config_path: config.config_path,
            desktop,
            self_signed_tls: matches!(config.tls, Some(ServerTls::SelfSigned)),
            device_control: Default::default(),
            user_state_lock: Default::default(),
            ssh_authorized_keys_lock,
            held_ssh_keys,
            ssh_key_operations: crate::http::ssh_keys::SshKeyOperations::default(),
            manual_ssh_keys: crate::http::ssh_keys::ManualSshKeys::default(),
            stop: ServerStop::new(),
            upgrade_lock: Arc::default(),
            boot_id: uuid::Uuid::new_v4().to_string().into(),
            agent_upgrades: Default::default(),
        };
        state.clone().restart_on_reexec_signal(reexec_requests);
        let app = build_app(state.clone());

        let tcp = match desktop_listener {
            Some(listener) => listener,
            None => tokio::net::TcpListener::bind(&address)
                .await
                .with_context(|| format!("Failed to bind to address {address}"))?,
        };
        let listener = crate::tls::ServerListener::new(tcp, tls_acceptor);
        if let Err(error) = redoor_core::systemd_notify::ready().await {
            log!(
                Level::Warning,
                "Failed to notify systemd readiness: {error}"
            );
        }
        let scheme = if server_endpoint.tls { "https" } else { "http" };
        println!("Server running on {scheme}://{address}");
        if !all_user_agents.is_empty() && state.desktop.is_none() {
            tokio::spawn(warn_if_restart_kills_managed_daemons());
        }

        // Registered after binding so sessions point daemons at a resolved port, and before
        // serving, so a daemon that reconnects at once finds its device desired-running.
        for (owner, agents) in &all_user_agents {
            launcher
                .register_all(owner, agents, &watchdogs, &router)
                .await
                .with_context(|| format!("Failed to register managed agents for user '{owner}'"))?;
        }
        if let Some(desktop) = state.desktop.clone() {
            desktop.start_built_in(&state).await?;
        }

        Ok(Self {
            app,
            listener,
            state,
            bind: config.bind,
            port: config.port,
            tls: server_endpoint.tls,
        })
    }

    /// Loads the configured certificate, creating the self-signed one when needed, and logs
    /// its fingerprint so users can compare it with the one their browser shows.
    async fn tls_acceptor(
        tls: &ServerTls,
        data_dir: &std::path::Path,
        bind: &str,
    ) -> Result<tokio_rustls::TlsAcceptor> {
        let certificate = crate::tls::ServerCertificate::prepare(tls, data_dir, bind)
            .await
            .context("Failed to prepare the TLS certificate")?;
        let acceptor = certificate
            .acceptor()
            .await
            .context("Failed to load the TLS certificate")?;
        log!(
            Level::Info,
            "Serving HTTPS: cert={}, sha256={}",
            certificate.cert_path().display(),
            certificate.fingerprint().await?
        );
        Ok(acceptor)
    }

    /// First-run demo: opens the login page when a desktop is available so `redoor server`
    /// alone is enough to try the UI.
    fn open_first_run_login(&self) {
        if !redoor_core::desktop::first_run_should_open_browser() {
            return;
        }
        let login_url = redoor_core::desktop::first_run_login_url(&self.bind, self.port, self.tls);
        println!("Opening {login_url}");
        tokio::spawn(async move {
            if let Err(error) = redoor_core::desktop::open_with_desktop(&login_url).await {
                log!(
                    Level::Warning,
                    "Failed to open first-run login URL: {error}"
                );
            }
        });
    }

    /// Serves HTTP until a stop is requested, then lets go of every managed device and returns
    /// why the server stops.
    ///
    /// Exec preserves process memory rather than dropping Rust values, so the sessions are
    /// ended here. On a restart their daemons keep running with their shells, and the new
    /// process starts a session to every device that was running. A failed serve drops them
    /// too. When the desktop app quits, the daemons are stopped instead.
    ///
    /// The listener is dropped before the re-exec; an open one would race the restarted
    /// process on the same port. Graceful shutdown stops accepting at once but then waits for
    /// every open request. A long download or a slow agent command would keep the server
    /// unreachable for its whole duration, so the wait is capped at [`SHUTDOWN_GRACE`]; the
    /// re-exec ends what is left. Nobody waits for the requests of an app that quits.
    async fn serve_until_restart(self) -> Result<StopReason> {
        let stop = self.state.stop.clone();
        let stopping = stop.clone();
        // The no-op tap is how axum offers `ConnectInfo<SocketAddr>` for a custom listener;
        // it only implements it directly for its own `TcpListener`.
        let serve = axum::serve(
            self.listener.tap_io(|_| {}),
            self.app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move { stopping.requested().await });
        let grace_expired = async {
            stop.requested().await;
            tokio::time::sleep(SHUTDOWN_GRACE).await;
        };
        let served = tokio::select! {
            served = serve.into_future() => served,
            () = grace_expired => Self::abandon_open_requests(),
            () = stop.shutdown_requested() => Ok(()),
        };
        if stop.reason() != Some(StopReason::Shutdown) {
            self.state.watchdog_registry.detach_all().await;
        }
        // Checked again, because the app may quit while the server restarts.
        if stop.reason() == Some(StopReason::Shutdown)
            && let Some(desktop) = &self.state.desktop
        {
            desktop.stop_devices(&self.state).await;
        }
        served.context("HTTP server failed")?;
        stop.reason()
            .context("The HTTP server ended without being asked to")
    }

    /// Gives up on the requests still open after the grace period; the restart drops them.
    fn abandon_open_requests() -> std::io::Result<()> {
        log!(
            Level::Warning,
            "Requests still open {}s after the restart began; restarting without them",
            SHUTDOWN_GRACE.as_secs()
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    /// Wraps the flattened server flags so tests parse them like the real CLI.
    #[derive(Parser)]
    struct TestCli {
        #[command(flatten)]
        args: CoordinatorArgs,
    }

    /// Parses server flags exactly as `redoor server` would.
    fn args(argv: &[&str]) -> CoordinatorArgs {
        TestCli::try_parse_from(std::iter::once("server").chain(argv.iter().copied()))
            .expect("test arguments should parse")
            .args
    }

    /// Parses a config fixture through the real file parser.
    async fn file(content: &str) -> RedoorConfig {
        let directory = redoor_core::test_support::TempDir::create();
        let path = directory.path().join("config.toml");
        tokio::fs::write(&path, content)
            .await
            .expect("fixture should be writable");
        redoor_core::config::parse_config_file(&path)
            .await
            .expect("fixture should parse")
    }

    /// A config whose `[server]` sets every value precedence applies to.
    const FULL_FILE: &str = r#"agent_token = "token"
[server]
username = "user"
password = "secret"
port = 4000
bind = "0.0.0.0"
log = "/file/server.log"
log_level = "debug"
log_format = "json"
"#;

    /// Resolves with an explicit environment and a throwaway home.
    fn resolve(
        args: &CoordinatorArgs,
        env: &ServerEnvironment,
        file: RedoorConfig,
    ) -> Result<ServerConfig> {
        ServerConfig::resolve(
            args,
            env,
            file,
            PathBuf::from("/etc/redoor/config.toml"),
            None,
            &AppPaths::for_home("redoor", "/home/test"),
        )
    }

    /// CLI flags beat both the environment and the file.
    #[tokio::test]
    async fn cli_beats_env_and_file() {
        let config = resolve(
            &args(&[
                "--port",
                "5000",
                "--bind",
                "127.0.0.2",
                "--log",
                "/cli.log",
                "--log-level",
                "error",
                "--log-format",
                "line",
            ]),
            &ServerEnvironment {
                log_level: Some("warn".into()),
                log_format: Some("json".into()),
                ..Default::default()
            },
            file(FULL_FILE).await,
        )
        .expect("config should resolve");
        // Every CLI value must win over the lower tiers.
        assert_eq!(config.listen_address(), "127.0.0.2:5000");
        assert_eq!(config.log, "/cli.log");
        assert_eq!(config.log_level, Level::Error);
        assert_eq!(config.log_format, LogFormat::Line);
    }

    /// The environment beats the file when the CLI is silent.
    #[tokio::test]
    async fn env_beats_file() {
        let config = resolve(
            &args(&[]),
            &ServerEnvironment {
                log_level: Some("warn".into()),
                log_format: Some("line".into()),
                ..Default::default()
            },
            file(FULL_FILE).await,
        )
        .expect("config should resolve");
        // Role env variables sit between CLI and TOML.
        assert_eq!(config.log_level, Level::Warning);
        assert_eq!(config.log_format, LogFormat::Line);
        // Values without an env override still come from the file.
        assert_eq!(config.listen_address(), "0.0.0.0:4000");
        assert_eq!(config.log, "/file/server.log");
    }

    /// Built-in defaults apply only when no tier sets a value.
    #[tokio::test]
    async fn defaults_fill_unset_values() {
        let config = resolve(
            &args(&[]),
            &ServerEnvironment::default(),
            file(
                r#"agent_token = "token"
[server]
username = "user"
password = "secret"
"#,
            )
            .await,
        )
        .expect("config should resolve");
        // Loopback on the documented port keeps a fresh install private.
        assert_eq!(config.listen_address(), "127.0.0.1:7666");
        // The log defaults into the namespace's data directory.
        assert_eq!(config.log, "/home/test/.local/share/redoor/server.log");
        assert_eq!(config.log_level, Level::Info);
        assert_eq!(config.log_format, LogFormat::Line);
    }

    /// An invalid environment value fails instead of silently falling back to the file.
    #[tokio::test]
    async fn invalid_env_value_is_an_error() {
        let error = resolve(
            &args(&[]),
            &ServerEnvironment {
                log_level: Some("loud".into()),
                ..Default::default()
            },
            file(FULL_FILE).await,
        )
        .err()
        .expect("an unknown level must be rejected");
        // The variable name tells operators which setting to fix.
        assert!(error.to_string().contains(LOG_LEVEL_ENV), "{error}");
    }

    /// Desktop mode listens on loopback only and gives its daemons their own orphan limits.
    #[test]
    fn desktop_settings_need_no_file() {
        let paths = AppPaths::for_home("redoor-desktop", "/home/test");
        let config = ServerConfig::for_desktop(&args(&["--desktop"]), &Default::default(), &paths)
            .expect("config should resolve");
        // Port 0 stands for the saved one, and nothing but loopback is possible.
        assert_eq!(config.listen_address(), "127.0.0.1:0");
        // No file may be read, shown or validated.
        assert!(config.config_path.is_none());
        assert_eq!(
            config.desktop_user.as_deref(),
            Some(desktop::DEFAULT_DESKTOP_USER)
        );
        // Local daemons end soon after a crash; SSH ones must survive a sleeping computer.
        assert_eq!(config.orphan_timeouts.local.as_secs(), 60);
        assert_eq!(config.orphan_timeouts.ssh.as_secs(), 24 * 60 * 60);

        let config = ServerConfig::for_desktop(
            &args(&["--desktop", "--port", "5000"]),
            &ServerEnvironment {
                desktop_user: Some("alice".into()),
                ..Default::default()
            },
            &paths,
        )
        .expect("config should resolve");
        // An explicit port and the user of an existing workspace are followed.
        assert_eq!(config.listen_address(), "127.0.0.1:5000");
        assert_eq!(config.desktop_user.as_deref(), Some("alice"));
    }

    /// Flags that would undo what desktop mode guarantees are refused.
    #[test]
    fn desktop_conflicts_with_server_flags() {
        for conflicting in [
            &["--config", "config.toml"][..],
            &["--bind", "0.0.0.0"],
            &["--daemon"],
        ] {
            let argv = ["server", "--desktop"].iter().chain(conflicting).copied();
            // clap reports the conflict before anything starts.
            assert!(TestCli::try_parse_from(argv).is_err(), "{conflicting:?}");
        }
    }

    /// Agent-only config files cannot start a server.
    #[tokio::test]
    async fn missing_server_section_is_rejected() {
        let error = resolve(
            &args(&[]),
            &ServerEnvironment::default(),
            file(
                r#"agent_token = "token"
[agent]
server = "http://localhost:1"
"#,
            )
            .await,
        )
        .err()
        .expect("a server needs [server]");
        // The message names the missing table.
        assert!(error.to_string().contains("[server]"), "{error}");
    }
}
