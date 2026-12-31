//! Turns an SSH-backed agent configuration into a launchable [`PreparedSshBackedAgent`].
//!
//! Preparation probes the remote host, installs a compatible binary when needed and
//! computes the SSH options; launching then only spawns `ssh` with a fresh random
//! reverse-forward port. Managed agents re-prepare on every watchdog cycle so the UI
//! always shows current sniff results; relays prepare once and relaunch many times.

use redoor_protocol::wire::handshake::AGENT_WS_PATH;
use std::path::Path;
use std::time::Instant;

use redoor_core::config::{SshBackedAgentConfig, default_agent_name};
use redoor_core::{log, log_error};
use redoor_protocol::ids::AgentId;
use redoor_protocol::wire::log::Level;

use super::managed_keys::ManagedKeyDevice;
use super::provision::{
    BinaryCheck, BinaryCheckResult, BinaryExpectation, InstallLayout, Installer,
    LAUNCH_NEEDS_INSTALL, LAUNCH_READY, PROBE_REPORT_LINES, ProbeCheck, RemoteSniff,
    force_upload_binary,
};
use super::shell::path_word;
use super::transport::{STREAM_FORWARD_FAILURE, SshHost, SshRunOptions};
use super::{ManagedSshDevice, ProvisionContext, ProvisionError, SessionSockets};
use crate::watchdog::{ManagedSession, ProvisioningStatusSink};
use redoor_protocol::wire::identity_key::Fingerprint;
use redoor_protocol::wire::managed::{ManagedConnect, ManagedLaunch};
use tokio::io::AsyncWriteExt;

/// Remembers the last random remote port so every retry necessarily chooses a
/// different candidate while sharing the same policy across launcher types.
#[derive(Clone, Default)]
pub(super) struct RandomRemotePort {
    /// Atomic state keeps cloned prepared agents coordinated across spawn calls.
    previous: std::sync::Arc<std::sync::atomic::AtomicU16>,
}

impl RandomRemotePort {
    /// Chooses the next IANA dynamic/private port and records it for the retry.
    pub(super) fn next(&self) -> u16 {
        let previous = self.previous.load(std::sync::atomic::Ordering::Relaxed);
        let port = random_remote_port(previous);
        log!(
            Level::Debug,
            "Selected random remote port: previous={}, next={}, range=49152..=65535",
            previous,
            port
        );
        self.previous
            .store(port, std::sync::atomic::Ordering::Relaxed);
        port
    }
}

/// Chooses an IANA dynamic/private port and excludes the immediately previous
/// choice so every managed or standalone retry uses a new tunnel endpoint.
fn random_remote_port(previous: u16) -> u16 {
    loop {
        let port = fastrand::u16(49152..=65535);
        if port != previous {
            return port;
        }
    }
}

/// WSS-only launch settings that preserve server identity across the localhost tunnel.
///
/// Used by relays to `https://` servers and by managed agents of a server with built-in TLS.
#[derive(Clone)]
pub(super) struct SecureServer {
    /// Logical authority retained in the URL for TLS SNI and HTTP Host handling.
    pub(super) authority: String,
    /// Whether the remote agent should deliberately skip certificate verification.
    pub(super) insecure: bool,
}

/// Where the reverse tunnel ends, as reached from the machine running `ssh`.
#[derive(Clone)]
pub(super) struct TunnelDestination {
    /// Host the local SSH client connects to for each forwarded connection.
    pub(super) host: String,
    /// Port the local SSH client connects to for each forwarded connection.
    pub(super) port: u16,
}

/// Settings in which a standalone relay differs from a server-managed agent.
#[derive(Default)]
pub(super) struct RelayOptions<'a> {
    /// Pipes stderr so the relay can detect OpenSSH forwarding failures and retry.
    pub(super) monitor_forward_failure: bool,
    /// Forces an operator-selected local binary onto the remote host.
    pub(super) binary_source: Option<&'a Path>,
    /// Isolates a standalone relay's remote PID and application data namespace.
    pub(super) agent_app_name: Option<String>,
    /// Operator-installed binary run as-is instead of the managed install.
    pub(super) remote_bin: Option<&'a str>,
    /// Directory the UI opens first, passed to the agent with `--home`.
    pub(super) home: Option<&'a str>,
    /// Fingerprint the agent requires of the server, passed with `--server-fingerprint`.
    pub(super) server_fingerprint: Option<&'a Fingerprint>,
}

/// Resolved values for one SSH-backed agent: the prepared host and the
/// ssh argv to run. Launchers use the shared random spawn method to start a
/// fresh child without re-sniffing the host or re-uploading the binary.
#[derive(Clone)]
pub(super) struct PreparedSshBackedAgent {
    pub(super) host: SshHost,
    /// Agent registration name passed with `--name`.
    pub(super) agent_name: String,
    /// Device id passed with `--agent-id`; owned by the server or relay config so wiped
    /// remote state and several entries on one `user@host` cannot change or share it.
    pub(super) agent_id: AgentId,
    /// Root CLI namespace passed explicitly so the remote process matches the server.
    pub(super) app_name: String,
    /// Remote executable path; a home or data directory prefix is expanded remotely by
    /// [`path_word`].
    pub(super) remote_bin: String,
    /// Directory the UI opens first, when configured; expanded like `remote_bin`.
    pub(super) home: Option<String>,
    /// Fingerprint the agent requires of the server, when the relay config names one.
    pub(super) server_fingerprint: Option<Fingerprint>,
    /// Where the reverse tunnel ends.
    pub(super) destination: TunnelDestination,
    /// SSH options shared by every launch (secret env, log file, stderr routing).
    pub(super) options: SshRunOptions,
    /// Shares random-port selection between standalone and managed launches.
    pub(super) random_remote_port: RandomRemotePort,
    /// WSS identity of the server; absent when the tunnel ends at a plain HTTP listener.
    pub(super) secure_server: Option<SecureServer>,
}

impl PreparedSshBackedAgent {
    /// Spawns the long-running ssh child on `remote_port` with `options`, starting
    /// `remote_bin` without checking it first.
    ///
    /// The returned `Child` is owned by the caller (the supervisor or relay) so it can
    /// wait for normal exit or kill it when the WebSocket goes stale.
    async fn spawn_on(
        &self,
        remote_port: u16,
        options: &SshRunOptions,
        remote_argv: &[String],
    ) -> std::io::Result<tokio::process::Child> {
        log!(
            Level::Info,
            "Spawning SSH-backed redoor agent: target={}, ssh_server_port={}, name={}, remote_bin={}, random_remote_port={}, destination={}:{}",
            self.host.target(),
            self.host.server_port_label(),
            self.agent_name,
            self.remote_bin,
            remote_port,
            self.destination.host,
            self.destination.port
        );
        let argv_refs: Vec<&str> = remote_argv.iter().map(String::as_str).collect();
        let script = format!(
            "{}exec {} \"$@\"",
            self.home_statement(),
            path_word(&self.remote_bin)
        );
        let result = self.host.spawn(&script, &argv_refs, options).await;
        match &result {
            Ok(child) => log!(
                Level::Debug,
                "SSH spawn succeeded: target={}, remote_port={}, child_id={:?}",
                self.host.target(),
                remote_port,
                child.id()
            ),
            Err(error) => log_error!(
                anyhow::Error::msg(error.to_string()),
                "SSH spawn failed: target={}, remote_port={}",
                self.host.target(),
                remote_port
            ),
        }
        result
    }

    /// Starts a relay attempt through a fresh random remote port and returns both the
    /// selected port and child so the relay can apply its retry policy.
    pub(super) async fn spawn_random(&self) -> std::io::Result<(u16, tokio::process::Child)> {
        let remote_port = self.random_remote_port.next();
        let (remote_argv, options) = self.launch_settings(remote_port);
        let child = self.spawn_on(remote_port, &options, &remote_argv).await?;
        Ok((remote_port, child))
    }

    /// Arguments of `redoor agent managed` in this agent's own namespace. Tunnel sessions pass
    /// the forward's socket path; direct HTTP(S) sessions omit it because there is no forward.
    fn managed_argv(&self, session_socket: Option<&str>) -> Vec<String> {
        let mut argv = vec![
            "--app-name".to_string(),
            self.app_name.clone(),
            "agent".to_string(),
            "managed".to_string(),
        ];
        if let Some(session_socket) = session_socket {
            argv.push("--session-socket".to_string());
            argv.push(session_socket.to_string());
        }
        argv
    }

    /// SSH options of a managed session: stdin kept for the payload and as the liveness
    /// signal, stderr piped for the watchdog's diagnostics, and an optional Unix socket
    /// forward to the server's listener when not connecting directly over HTTP(S).
    fn managed_session_options(&self, socket: Option<&str>) -> SshRunOptions {
        let options = SshRunOptions::default()
            .with_managed_agent()
            .with_piped_stdin()
            .with_piped_stderr();
        match socket {
            Some(socket) => options.with_stream_forward(
                socket,
                self.destination.host.clone(),
                self.destination.port,
            ),
            None => options,
        }
    }

    /// Appends `--home` to the agent's arguments inside the launch script, so a
    /// home-relative directory is expanded on the device like the binary path.
    fn home_statement(&self) -> String {
        match &self.home {
            Some(home) => format!("set -- \"$@\" --home {}; ", path_word(home)),
            None => String::new(),
        }
    }

    /// Builds the matching remote agent argv and reverse-forward options so the
    /// agent always connects to the random port SSH actually requested.
    pub(super) fn launch_settings(&self, remote_port: u16) -> (Vec<String>, SshRunOptions) {
        let server_url = match &self.secure_server {
            Some(server) => format!("wss://{}{AGENT_WS_PATH}", server.authority),
            None => format!("ws://localhost:{remote_port}{AGENT_WS_PATH}"),
        };
        let mut remote_argv = vec![
            "--app-name".to_string(),
            self.app_name.clone(),
            "agent".to_string(),
            server_url,
            "--exit-on-stdin-eof".to_string(),
            "--log-format".to_string(),
            "line".to_string(),
            "--name".to_string(),
            self.agent_name.clone(),
            "--agent-id".to_string(),
            self.agent_id.to_string(),
        ];
        if let Some(fingerprint) = &self.server_fingerprint {
            remote_argv.push("--server-fingerprint".to_string());
            remote_argv.push(fingerprint.to_string());
        }
        if let Some(server) = &self.secure_server {
            remote_argv.push("--connect-address".to_string());
            remote_argv.push(format!("localhost:{remote_port}"));
            if server.insecure {
                remote_argv.push("--insecure-tls".to_string());
            }
        }
        log!(
            Level::Debug,
            "Built SSH launch settings: target={}, remote_port={}, remote_argv={:?}",
            self.host.target(),
            remote_port,
            remote_argv
        );
        let options = self.options.clone().with_reverse_forward(
            remote_port,
            self.destination.host.clone(),
            self.destination.port,
        );
        (remote_argv, options)
    }
}

/// One preparation run: the target's settings plus the local context, consumed by
/// [`Preparation::run`] step by step.
pub(super) struct Preparation<'a> {
    /// Target settings from TOML or the relay definition.
    pub(super) config: &'a SshBackedAgentConfig,
    /// Where the reverse tunnel ends.
    pub(super) destination: TunnelDestination,
    /// Secret handed to the remote agent through SSH stdin.
    pub(super) agent_token: &'a str,
    /// Retains TLS server identity while transport connects through the tunnel; `None` when
    /// the tunnel ends at a plain HTTP listener.
    pub(super) secure_server: Option<SecureServer>,
    /// Relay-only behavior; defaults describe a managed agent.
    pub(super) relay: RelayOptions<'a>,
    /// Local namespace and release cache.
    pub(super) provision: &'a ProvisionContext,
    /// Progress lines for the lifecycle UI.
    pub(super) status: &'a ProvisioningStatusSink,
}

impl Preparation<'_> {
    /// Probes and installs as needed, then assembles the launchable agent. Used by relays,
    /// which start the agent later and repeatedly from the prepared state.
    pub(super) async fn run(self) -> Result<PreparedSshBackedAgent, ProvisionError> {
        let started = Instant::now();
        let mut prepared = self.assemble().await?;
        match self.install_binary(&prepared.host).await {
            Ok(remote_bin) => prepared.remote_bin = remote_bin,
            Err(error) => {
                log_error!(
                    anyhow::Error::msg(error.to_string()),
                    "SSH prepare failed: target={}, elapsed={:?}",
                    self.config.target,
                    started.elapsed()
                );
                return Err(error);
            }
        }
        log!(
            Level::Info,
            "Prepared redoor agent on remote host: name={}, agent_id={}, remote_bin={}, home={:?}, log={:?}, elapsed={:?}",
            prepared.agent_name,
            prepared.agent_id,
            prepared.remote_bin,
            prepared.home,
            self.config.log,
            started.elapsed()
        );
        Ok(prepared)
    }

    /// Starts a server-managed agent's session: `redoor agent managed` with `launch` on its
    /// stdin. Without `callback_url`, the session carries a Unix socket reverse forward; with
    /// `callback_url`, no tunnel is opened and the daemon connects directly over HTTP(S). The
    /// binary at the managed install path is probed in the same SSH session that starts it, so
    /// a device with a current binary needs one session; only a missing or stale binary costs
    /// an upload and a second start.
    ///
    /// A failed forward means sshd refuses stream-local forwarding or the directory went
    /// away, so the socket directory is resolved again on the next cycle.
    pub(super) async fn start_managed(
        self,
        launch: ManagedLaunch,
        device: &ManagedSshDevice,
        daemon_may_run: &crate::watchdog::DaemonMayRun,
    ) -> Result<ManagedSession, ProvisionError> {
        let started = Instant::now();
        let prepared = self.assemble().await?;
        let transport = match self.config.callback_url.as_deref() {
            Some(url) => ManagedTransport::Direct(
                redoor_core::config::validate_callback_url(url)
                    .map_err(ProvisionError::Configuration)?,
            ),
            None => ManagedTransport::Tunnel(
                device
                    .sockets(&prepared.host, &prepared.app_name, self.status)
                    .await?,
            ),
        };
        let result = self
            .start_session(&prepared, launch, &transport, device, daemon_may_run)
            .await;
        if is_stream_forward_failure(&result) {
            device.forget_socket_dir();
        }
        match &result {
            Ok(session) => log!(
                Level::Info,
                "Started managed SSH agent session: target={}, name={}, agent_id={}, daemon_pid={}, outcome={:?}, elapsed={:?}",
                self.config.target,
                prepared.agent_name,
                prepared.agent_id,
                session.daemon.pid,
                session.daemon.outcome,
                started.elapsed()
            ),
            Err(error) => log_error!(
                anyhow::Error::msg(error.to_string()),
                "Managed SSH agent start failed: target={}, name={}, agent_id={}, elapsed={:?}",
                self.config.target,
                prepared.agent_name,
                prepared.agent_id,
                started.elapsed()
            ),
        }
        result
    }

    /// One attempt of [`Self::start_managed`]: installs the binary when needed, starts the
    /// session, sends the payload and reads the ensure report.
    async fn start_session(
        &self,
        prepared: &PreparedSshBackedAgent,
        mut launch: ManagedLaunch,
        transport: &ManagedTransport,
        device: &ManagedSshDevice,
        daemon_may_run: &crate::watchdog::DaemonMayRun,
    ) -> Result<ManagedSession, ProvisionError> {
        transport.apply(&mut launch);
        let (mut child, remote_bin) = Installer {
            host: &prepared.host,
            layout: &self.layout(),
            provision: self.provision,
            status: self.status,
        }
        .ensure(&mut LaunchCheck {
            prepared,
            sockets: transport.sockets(),
            status: self.status,
        })
        .await?;
        device.set_remote_bin(remote_bin);
        let mut stdin = child.stdin.take().ok_or_else(|| {
            ProvisionError::Remote("the agent session's stdin is not piped".to_string())
        })?;
        daemon_may_run.mark();
        let written = stdin.write_all(launch.to_line().as_bytes()).await;
        // The pipe stays open: its end is how the session learns that the server dropped it.
        child.stdin = Some(stdin);
        self.status.report("Ensuring the agent daemon runs");
        match crate::managed_session::read_report(&mut child).await {
            Ok(daemon) => Ok(ManagedSession { child, daemon }),
            Err(crate::managed_session::ReportError::Ended {
                status: Some(status),
                stderr,
            }) => Err(ProvisionError::Io(std::io::Error::other(
                prepared.host.failure_message(
                    "agent session",
                    &super::transport::SshOutput { status, stderr },
                ),
            ))),
            Err(error) => {
                let mut message = error.message("SSH process");
                if let Err(write) = written {
                    message.push_str(&format!("\nSending the launch payload failed: {write}"));
                }
                Err(ProvisionError::Remote(message))
            }
        }
    }

    /// Builds the launchable agent for the requested binary path without touching the host.
    async fn assemble(&self) -> Result<PreparedSshBackedAgent, ProvisionError> {
        // Checked before touching the host: an entry without an id cannot register anyway.
        let agent_id = self.config.id.clone().ok_or_else(|| {
            ProvisionError::Configuration(format!(
                "SSH agent '{}' has no device id in the config",
                self.config.target
            ))
        })?;
        let host = self.ssh_host().await?;
        let agent_name = self
            .config
            .name
            .clone()
            .unwrap_or_else(|| default_agent_name(&self.config.target));
        Ok(PreparedSshBackedAgent {
            options: self.run_options(),
            host,
            agent_name,
            agent_id,
            app_name: self
                .relay
                .agent_app_name
                .clone()
                .unwrap_or_else(|| self.provision.app_name.clone()),
            remote_bin: self.requested_remote_bin(),
            home: self.relay.home.map(str::to_string),
            server_fingerprint: self.relay.server_fingerprint.cloned(),
            destination: self.destination.clone(),
            random_remote_port: RandomRemotePort::default(),
            secure_server: self.secure_server.clone(),
        })
    }

    /// Builds the SSH connection parameters from the target settings. A device with a
    /// managed key uses only that key and its pinned host key, for the probe, the binary
    /// upload and the agent session alike.
    async fn ssh_host(&self) -> Result<SshHost, ProvisionError> {
        ManagedKeyDevice::new(
            self.config.clone(),
            self.provision.ssh_keys.clone(),
            self.provision.held_ssh_keys.clone(),
        )?
        .connection_host()
        .await
    }

    /// Where the device keeps this server's binaries, under its `install_dir` when it has one.
    fn layout(&self) -> InstallLayout {
        InstallLayout::new(&self.provision.app_name, self.config.install_dir.as_deref())
    }

    /// A relay's operator-chosen path, or the versioned release install.
    fn requested_remote_bin(&self) -> String {
        self.relay
            .remote_bin
            .map_or_else(|| self.layout().release_bin(), str::to_string)
    }

    /// Makes sure a usable binary exists remotely and returns the path to run.
    ///
    /// A relay `binary_source` always uploads. Otherwise a relay's `remote_bin` is
    /// trusted as-is (probing and reinstalling would clobber a binary placed there on
    /// purpose), and only the managed install is sniffed and provisioned, so a fresh host
    /// works without a manual install.
    async fn install_binary(&self, host: &SshHost) -> Result<String, ProvisionError> {
        let remote_bin = self.requested_remote_bin();
        if let Some(binary_source) = self.relay.binary_source {
            return self.force_upload(host, binary_source, &remote_bin).await;
        }
        if self.relay.remote_bin.is_some() {
            self.trust_operator_binary(&remote_bin);
            return Ok(remote_bin);
        }
        log!(
            Level::Info,
            "Sniffing SSH target before relay: target={}, ssh_server_port={}",
            self.config.target,
            host.server_port_label()
        );
        Installer {
            host,
            layout: &self.layout(),
            provision: self.provision,
            status: self.status,
        }
        .ensure(&mut ProbeCheck { host })
        .await
    }

    /// Replaces the remote binary with an operator-selected local file.
    async fn force_upload(
        &self,
        host: &SshHost,
        binary_source: &Path,
        remote_bin: &str,
    ) -> Result<String, ProvisionError> {
        log!(
            Level::Info,
            "Force-uploading operator-provided binary before relay: target={}, binary_source={}, remote_bin={}",
            self.config.target,
            binary_source.display(),
            remote_bin
        );
        force_upload_binary(host, binary_source, remote_bin, self.status).await
    }

    /// Reports that an operator-provided path is used without touching it.
    fn trust_operator_binary(&self, remote_bin: &str) {
        self.status.report(format!(
            "Using operator-provided remote binary at {remote_bin}"
        ));
        log!(
            Level::Info,
            "Using operator-provided remote binary without sniffing or provisioning: target={}, remote_bin={}",
            self.config.target,
            remote_bin
        );
    }

    /// SSH options shared by every launch: the token as stdin secret, the log file and,
    /// for relays, piped stderr for forward-failure detection.
    fn run_options(&self) -> SshRunOptions {
        let mut options =
            SshRunOptions::default().with_secret_env("REDOOR_AGENT_TOKEN", self.agent_token);
        if let Some(log) = &self.config.log {
            options = options.with_log_file(self.provision.log_file(log));
        }
        if self.relay.monitor_forward_failure {
            options = options.with_piped_stderr();
        }
        options
    }
}

/// How a managed SSH agent's daemon reaches the server.
enum ManagedTransport {
    /// Through an SSH Unix-socket reverse forward; the daemon connects to the stable symlink.
    Tunnel(SessionSockets),
    /// Directly over HTTP(S)/WS(S) to a configured callback address without an SSH tunnel.
    Direct(redoor_core::server_address::ServerAddress),
}

impl ManagedTransport {
    /// Applies the chosen transport to the daemon's launch payload. Direct connections verify
    /// TLS certificates normally instead of inheriting the server's loopback `insecure_tls`.
    fn apply(&self, launch: &mut ManagedLaunch) {
        match self {
            Self::Tunnel(sockets) => {
                launch.connect = ManagedConnect::Unix(sockets.stable());
            }
            Self::Direct(address) => {
                launch.server_url = address.websocket_url();
                launch.insecure_tls = false;
                launch.connect = ManagedConnect::Tcp(address.authority());
            }
        }
    }

    /// Returns the tunnel socket paths when SSH forwarding is used.
    fn sockets(&self) -> Option<&SessionSockets> {
        match self {
            Self::Tunnel(sockets) => Some(sockets),
            Self::Direct(_) => None,
        }
    }
}

/// Checks a managed agent's binary by starting its session with the launch script, which
/// probes first and only `exec`s a matching binary; the ready value is the running ssh child
/// and the expanded path of the binary it runs.
struct LaunchCheck<'a> {
    /// The agent to start.
    prepared: &'a PreparedSshBackedAgent,
    /// Where each session's Unix socket forward listens; absent for direct HTTP(S) connections.
    sockets: Option<&'a SessionSockets>,
    /// Progress lines for the lifecycle UI.
    status: &'a ProvisioningStatusSink,
}

impl BinaryCheck for LaunchCheck<'_> {
    type Ready = (tokio::process::Child, String);

    async fn check(
        &mut self,
        remote_bin: &str,
        expect: &BinaryExpectation,
    ) -> Result<BinaryCheckResult<Self::Ready>, ProvisionError> {
        let prepared = self.prepared;
        let target = prepared.host.target();
        // Every tunnel session gets its own socket: sshd keeps a forward's socket file after
        // the session ends, so the next session could not bind the same path.
        let session_socket = self.sockets.map(SessionSockets::next_session);
        let options = prepared.managed_session_options(session_socket.as_deref());
        let argv = prepared.managed_argv(session_socket.as_deref());
        let argv_refs: Vec<&str> = argv.iter().map(String::as_str).collect();
        let script = expect.launch_script(remote_bin);
        log!(
            Level::Info,
            "Starting the managed agent session if its binary matches: target={}, ssh_server_port={}, name={}, remote_bin={}, destination={}:{}",
            target,
            prepared.host.server_port_label(),
            prepared.agent_name,
            remote_bin,
            prepared.destination.host,
            prepared.destination.port
        );
        // A dropped child kills the ssh client, which ends the session without touching the
        // daemon, so every early return below leaves nothing behind but a running daemon.
        let reported = prepared
            .host
            .spawn_with_report(
                &script,
                &argv_refs,
                &options,
                PROBE_REPORT_LINES + 1,
                "agent start",
            )
            .await?;
        let mut child = reported.child;
        let (probe, decision) = reported.report.split_at(PROBE_REPORT_LINES);
        let sniff = RemoteSniff::parse(target, probe)?;
        match decision.first().map(String::as_str) {
            Some(LAUNCH_READY) => {
                self.status.report(format!(
                    "Starting the agent session with {}",
                    sniff.remote_bin
                ));
                let remote_bin = sniff.remote_bin.clone();
                Ok(BinaryCheckResult {
                    sniff,
                    ready: Some((child, remote_bin)),
                })
            }
            Some(LAUNCH_NEEDS_INSTALL) => {
                // The script exits right after the report; waiting reaps the ssh client.
                match child.wait().await {
                    Ok(status) => log!(
                        Level::Debug,
                        "Launch script found no matching binary: target={}, remote_bin={}, exit_status={}",
                        target,
                        sniff.remote_bin,
                        status.code().unwrap_or(-1)
                    ),
                    Err(error) => redoor_core::log_failure!(
                        Level::Error,
                        "Waiting for the finished launch script failed: target={}, error={:#}",
                        target,
                        error
                    ),
                }
                Ok(BinaryCheckResult { sniff, ready: None })
            }
            other => {
                redoor_core::log_failure!(
                    Level::Error,
                    "Launch script printed an unexpected decision: target={}, decision={:?}, report={:?}",
                    target,
                    other,
                    reported.report
                );
                Err(ProvisionError::Remote(format!(
                    "unexpected launch output from {target}: {other:?}; expected '{LAUNCH_READY}' or '{LAUNCH_NEEDS_INSTALL}'"
                )))
            }
        }
    }
}

/// Whether a start failed because the Unix socket forward could not be created.
fn is_stream_forward_failure(result: &Result<ManagedSession, ProvisionError>) -> bool {
    result.as_ref().err().is_some_and(|error| {
        error
            .to_string()
            .to_ascii_lowercase()
            .contains(STREAM_FORWARD_FAILURE)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_protocol::wire::identity_key::IdentityKey;

    /// Verifies cloned prepared-agent state cannot immediately reuse the port
    /// selected by another launcher attempt.
    #[test]
    fn random_port_state_is_shared_across_clones() {
        let ports = RandomRemotePort::default();
        let cloned = ports.clone();
        let first = ports.next();
        let second = cloned.next();

        // Shared retry state must force the next attempt onto a different endpoint.
        assert_ne!(first, second);
        // Both launcher types must stay inside the IANA dynamic/private range.
        assert!((49152..=65535).contains(&second));
    }

    /// Verifies managed tunnel ports stay in the dynamic/private range and a
    /// retry cannot repeat the port that just failed to bind.
    #[test]
    fn random_remote_port_uses_new_dynamic_port() {
        let first = random_remote_port(0);
        let second = random_remote_port(first);

        // Dynamic ports avoid commonly configured services on the remote host.
        assert!((49152..=65535).contains(&first));
        // A failed forward must retry with a genuinely new remote endpoint.
        assert_ne!(second, first);
        // Every retry must remain inside the dynamic/private range.
        assert!((49152..=65535).contains(&second));
    }

    /// Builds prepared state without touching an SSH host so launch argv can be checked directly.
    fn prepared_agent(secure_server: Option<SecureServer>) -> PreparedSshBackedAgent {
        PreparedSshBackedAgent {
            host: SshHost::new("user@target".to_string()),
            agent_name: "target".to_string(),
            agent_id: AgentId::generate(),
            app_name: "redoor".to_string(),
            remote_bin: "/tmp/redoor".to_string(),
            home: None,
            server_fingerprint: Some(IdentityKey::from_seed(&[1; 32]).public_key().fingerprint()),
            destination: TunnelDestination {
                host: "redoor.example".to_string(),
                port: 443,
            },
            options: SshRunOptions::default(),
            random_remote_port: RandomRemotePort::default(),
            secure_server,
        }
    }

    /// Keeps existing plain routes pointed directly at the random tunnel listener.
    #[test]
    fn plain_launch_uses_random_tunnel_url() {
        let prepared = prepared_agent(None);
        let (argv, _options) = prepared.launch_settings(52123);

        // Plain routing must retain its existing URL and avoid hidden TLS routing flags.
        assert!(
            argv.iter()
                .any(|value| value == "ws://localhost:52123/api/v1/agent/ws")
        );
        // SSH channel EOF must stop the remote process instead of leaving its PID lock held.
        assert!(argv.iter().any(|value| value == "--exit-on-stdin-eof"));
        let fingerprint = argv
            .iter()
            .position(|value| value == "--server-fingerprint");
        // The remote agent has no config file, so the relay's fingerprint must reach it here.
        assert!(fingerprint.is_some_and(|index| argv[index + 1].starts_with("SHA256:")));
        assert!(!argv.iter().any(|value| value == "--connect-address"));
        assert!(!argv.iter().any(|value| value == "--insecure-tls"));
    }

    /// Keeps WSS server identity stable while retries change only the physical tunnel endpoint.
    #[test]
    fn secure_launch_separates_authority_from_tunnel() {
        let prepared = prepared_agent(Some(SecureServer {
            authority: "redoor.example:443".to_string(),
            insecure: true,
        }));
        let (first_argv, _options) = prepared.launch_settings(52123);
        let (second_argv, _options) = prepared.launch_settings(52124);

        // The logical URL supplies both SNI and WebSocket authority across tunnel retries.
        assert!(
            first_argv
                .iter()
                .any(|value| value == "wss://redoor.example:443/api/v1/agent/ws")
        );
        assert!(
            second_argv
                .iter()
                .any(|value| value == "wss://redoor.example:443/api/v1/agent/ws")
        );
        // Each retry must direct TCP to the newly selected remote SSH listener.
        assert!(first_argv.iter().any(|value| value == "localhost:52123"));
        assert!(second_argv.iter().any(|value| value == "localhost:52124"));
        // The explicit insecure choice must be propagated without exposing the agent token.
        assert!(first_argv.iter().any(|value| value == "--insecure-tls"));
        assert!(!first_argv.iter().any(|value| value == "secret"));
    }

    /// Direct HTTP(S) mode skips the SSH reverse forward and `--session-socket` flag, while
    /// pointing the managed launch payload straight at the callback address with verified TLS.
    #[test]
    fn direct_managed_transport_skips_tunnel_and_sets_callback_url() {
        let prepared = prepared_agent(None);
        let direct_argv = prepared.managed_argv(None);
        let direct_options = prepared.managed_session_options(None);
        // Without a tunnel socket, the remote session must not expect `--session-socket` or `-R`.
        assert!(!direct_argv.iter().any(|arg| arg == "--session-socket"));
        assert!(direct_options.reverse_forwards.is_empty());

        let tunnel_argv = prepared.managed_argv(Some("/tmp/redoor-dev_x-12345678.sock"));
        let tunnel_options =
            prepared.managed_session_options(Some("/tmp/redoor-dev_x-12345678.sock"));
        // Tunnel mode retains the per-session socket argument and stream-local forward.
        assert!(tunnel_argv.iter().any(|arg| arg == "--session-socket"));
        assert_eq!(tunnel_options.reverse_forwards.len(), 1);

        let mut launch = ManagedLaunch {
            server_key: IdentityKey::from_seed(&[1; 32]).public_key(),
            token: "secret-token".to_string(),
            agent_id: AgentId::generate(),
            name: "remote".to_string(),
            server_url: "wss://localhost:7666/api/v1/agent/ws".to_string(),
            insecure_tls: true,
            home: None,
            connect: ManagedConnect::Tcp("localhost:7666".to_string()),
            orphan_timeout: 86_400,
            replace: false,
            server_connected: false,
        };
        let address = redoor_core::config::validate_callback_url("https://redoor.example.com")
            .expect("valid callback url");
        ManagedTransport::Direct(address).apply(&mut launch);
        // Direct connections target the reverse proxy URL and verify TLS certificates.
        assert_eq!(
            launch.server_url,
            "wss://redoor.example.com/api/v1/agent/ws"
        );
        assert!(!launch.insecure_tls);
        assert_eq!(
            launch.connect,
            ManagedConnect::Tcp("redoor.example.com:443".to_string())
        );
    }
}
