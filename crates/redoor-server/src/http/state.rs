//! Shared handler state and server CLI arguments.

use std::path::PathBuf;
use std::sync::Arc;

use crate::actors;
use crate::one_time_token_registry::OneTimeTokenRegistry;
use crate::watchdog::WatchdogRegistry;
use clap::Args;
use redoor_core::logging::LogFormat;
use redoor_protocol::wire::log::Level;

use super::auth::AuthState;
use super::mcp::McpState;
use super::tokens::TokenStore;

/// Everything handlers need, cloned cheaply per request because every member is a handle.
#[derive(Clone)]
pub(crate) struct ServerState {
    /// Namespace, data directories and websocket timings chosen at process start.
    pub(crate) runtime: redoor_core::runtime::RuntimeContext,
    /// Release cache shared by agent upgrades and SSH provisioning.
    pub(crate) binaries: crate::binaries::BinaryCache,
    /// Registers managed supervisors for startup inventory and configuration routes alike.
    pub(crate) launcher: super::watchdog::ManagedLauncher,
    pub(crate) router_ref: actors::router::RouterHandle,
    /// Typed one-shot agent commands with their deadlines and cancel-on-abandon behavior.
    pub(crate) agents: super::agent_client::AgentClient,
    /// The index of terminal sessions, which run in the agents and outlive both the browser
    /// sockets viewing them and server restarts.
    pub(crate) terminals: crate::terminals::registry::TerminalRegistry,
    /// Starts copies and moves for REST and MCP alike.
    pub(crate) transfers: super::services::transfer::TransferService,
    /// Shared registry of agent supervisors. The WebSocket session uses
    /// this to look up the supervisor for the agent it just registered
    /// and signal it when the connection goes stale.
    pub(crate) watchdog_registry: WatchdogRegistry,
    /// Keeps download credentials process-local and atomically single-use.
    pub(crate) one_time_token_registry: OneTimeTokenRegistry,
    /// Correlates client-owned upload requests while their destination workers are still active.
    pub(crate) upload_requests: super::upload_requests::UploadRequests,
    /// Recent agents refused for speaking another protocol version, shown in the UI.
    pub(crate) protocol_mismatches: crate::protocol_mismatches::ProtocolMismatches,
    /// The key agents recognize this server by.
    pub(crate) identity_key: Arc<redoor_protocol::wire::identity_key::IdentityKey>,
    /// Users' decisions about agents the server did not start, and the agents waiting for one.
    pub(crate) agent_approvals: crate::agent_approvals::AgentApprovals,
    /// Validates opaque cookies against durable, server-side session files.
    pub(crate) auth: AuthState,
    /// Per-user accounts (`account.json`) and their agent tokens.
    pub(crate) accounts: crate::workspaces::UserAccountStore,
    /// Per-user managed devices (`agents.json`).
    pub(crate) user_agents: crate::workspaces::UserAgentsStore,
    /// OpenID Connect sign-in, present only when `[server.oidc]` is configured.
    pub(crate) oidc: Option<Arc<super::oidc::OidcClient>>,
    /// The server-owned access token table used by REST and MCP authentication.
    pub(crate) tokens: TokenStore,
    /// `redoor remote login` requests waiting for approval in the browser, in memory only.
    pub(crate) cli_logins: super::cli_logins::CliLoginStore,
    /// Enforces MCP-specific origin, rate, and concurrency policy outside browser auth.
    pub(crate) mcp: McpState,
    /// Absolute path of the TOML config loaded at process start (for the server
    /// home UI and so restart can re-validate the same file); `None` in desktop mode, which
    /// has none.
    pub(crate) config_path: Option<PathBuf>,
    /// Present when the server runs as the desktop app's sidecar.
    pub(crate) desktop: Option<Arc<super::desktop::DesktopMode>>,
    /// Whether the server serves HTTPS with its generated self-signed certificate, so the UI
    /// tells standalone agents to skip certificate verification.
    pub(crate) self_signed_tls: bool,
    /// Lets one request at a time change managed devices; taken with
    /// [`ServerState::lock_devices`].
    pub(crate) device_control: crate::watchdog::DeviceControlLock,
    /// Lets one request at a time change users' UI state documents and editor buffers.
    pub(crate) user_state_lock: super::user_state::UserStateLock,
    /// The account's vault (`vault.json`), which encrypts `.redoorencrypted` files.
    pub(crate) vault: crate::vault::VaultStore,
    /// Browsers' vault device secrets, in memory only, so the vault's idle lock holds even
    /// with no redoor tab open and a server restart locks every browser.
    pub(crate) vault_devices: crate::vault::devices::VaultDeviceStore,
    /// Process-wide lock serializing `authorized_keys` rewrites across per-user SSH key stores.
    pub(crate) ssh_authorized_keys_lock: Arc<tokio::sync::Mutex<()>>,
    /// Decrypted SSH keys of running devices, shared with the launcher's provisioning.
    pub(crate) held_ssh_keys: crate::ssh::held_keys::HeldSshKeys,
    /// Devices with a key operation or edit in progress, so they cannot race each other.
    pub(crate) ssh_key_operations: super::ssh_keys::SshKeyOperations,
    /// Keys of manual SSH key setups waiting for the user to add them to their device.
    pub(crate) manual_ssh_keys: super::ssh_keys::ManualSshKeys,
    /// Ends serving; a restart uses it after a successful pre-validation, so the listener is
    /// dropped before exec.
    pub(crate) stop: super::restart::ServerStop,
    /// Held while `redoor upgrade` installs, so two installs never race over the binary.
    pub(crate) upgrade_lock: Arc<tokio::sync::Mutex<()>>,
    /// Random id of this process image, reported by `GET /api/v1/server` so the UI can tell
    /// a restarted server from the one it asked to restart.
    pub(crate) boot_id: Arc<str>,
    /// Agent upgrades running in the background, and the last outcome of each.
    pub(crate) agent_upgrades: super::agents::upgrade::AgentUpgrades,
}

impl ServerState {
    /// Returns the managed SSH key store scoped to `owner`'s workspace (`<user_dir>/ssh/`).
    pub(crate) fn ssh_keys_for(
        &self,
        owner: &str,
    ) -> Result<crate::ssh::keys::SshKeyStore, super::error::ApiError> {
        crate::ssh::keys::SshKeyStore::for_user(
            &self.runtime.paths,
            owner,
            self.ssh_authorized_keys_lock.clone(),
        )
        .map_err(|error| super::error::ApiError::internal(error.to_string()))
    }
}

/// Arguments for `redoor server`.
///
/// All server-level fields are `Option` so `run_server` can apply
/// CLI > env > config file > default. Clap `env` fills each field when the
/// flag is omitted, so resolution is simply `args.or(config).or(default)`.
#[derive(Args)]
#[command(author, version, about)]
pub struct CoordinatorArgs {
    /// Detach the server from the terminal and continue running in the background.
    #[arg(long)]
    pub daemon: bool,
    /// Runs as the sidecar of the desktop app, controlled through stdin and stdout. Hidden:
    /// only the app can use it.
    #[arg(long, hide = true, conflicts_with_all = ["config", "bind", "daemon"])]
    pub desktop: bool,
    /// Port to listen on. Overrides `REDOOR_PORT` and `[server].port`.
    /// Defaults to 7666 when not set anywhere.
    #[arg(long, env = "REDOOR_PORT")]
    pub(crate) port: Option<u16>,
    /// Address to bind the HTTP listener on (e.g. "0.0.0.0" to expose
    /// beyond localhost). Overrides `[server].bind`. Defaults to 127.0.0.1
    /// when not set anywhere.
    #[arg(long)]
    pub(crate) bind: Option<String>,
    /// Server log file path. Overrides `[server].log`. Defaults to
    /// `~/.local/share/<app-name>/server.log` for non-root users.
    #[arg(long, env = "REDOOR_SERVER_LOG")]
    pub(crate) log: Option<String>,
    /// Initial threshold. CLI overrides role environment, TOML, and the info default.
    #[arg(long = "log-level")]
    pub(crate) log_level: Option<Level>,
    /// Process output format. CLI overrides role environment, TOML, and line.
    #[arg(long = "log-format")]
    pub(crate) log_format: Option<LogFormat>,
    /// Path to the TOML config file. When omitted, Redoor loads or creates
    /// `/etc/<app-name>/config.toml` as root, otherwise `~/.config/<app-name>/config.toml`.
    /// `[server]` holds listener and login settings (`[[server.users]]`, `[server.oidc]`).
    /// Managed devices and per-user agent tokens are stored in each user's workspace under
    /// `<data_dir>/users/<user>/` and managed from the UI or API.
    #[arg(long)]
    pub(crate) config: Option<String>,
    /// How long a managed agent's daemon may stay without a server before it exits. Hidden:
    /// it exists so tests can use a short limit instead of the 24 hour default.
    #[arg(
        long,
        env = "REDOOR_MANAGED_ORPHAN_TIMEOUT",
        value_parser = redoor_core::websocket::parse_duration_millis,
        hide = true
    )]
    pub(crate) managed_orphan_timeout: Option<std::time::Duration>,
}
