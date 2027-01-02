//! Server-side glue between the generic [`crate::watchdog`] supervisor
//! and the configured [`AgentConfig`] entries.
//!
//! Each agent config gets one supervisor task. The supervisor uses a closure that knows how
//! to run that agent's session: `redoor agent managed` as a local child, or over `ssh` with a
//! Unix socket forward. The closure is re-invoked on every cycle, so it must be safe to call
//! repeatedly. Every managed agent's daemon runs in its own namespace,
//! `<server app name>-<agent id>`, which gives it its own lock, log, config dir and partial
//! uploads, so several entries on one `user@host` stay apart.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::actors::router::{
    ApplyManagedLifecycleRequest, RegisterManagedAgentRequest, RouterHandle, RouterMsg,
};
use crate::managed_agent_keys::ManagedAgentKeys;
use crate::ssh::{ManagedRemoteAction, ManagedSshDevice};
use crate::watchdog::{
    CycleRequest, DaemonIdentity, ManagedSession, RemoteJob, SnapshotCallback, SpawnError, SpawnFn,
    SupersedeCallback, WatchdogRegistry, spawn_supervisor,
};
use crate::workspaces::{AgentKey, UserAccountStore};
use anyhow::Result;
use redoor_core::config::{
    AgentConfig, LocalAgentConfig, SshBackedAgentConfig, default_local_agent_name,
};
use redoor_core::log;
use redoor_core::paths::AppPaths;
use redoor_protocol::ids::AgentId;
use redoor_protocol::wire::identity_key::IdentityPublicKey;
use redoor_protocol::wire::log::Level;
use redoor_protocol::wire::managed::{ManagedConnect, ManagedLaunch};
use tokio::io::AsyncWriteExt;

/// How long a managed daemon may stay without an accepted connection before it exits.
pub(crate) const DEFAULT_ORPHAN_TIMEOUT: Duration = Duration::from_secs(24 * 60 * 60);

/// Orphan limits per kind of device, because desktop mode needs different ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OrphanTimeouts {
    /// For daemons on this computer.
    pub(crate) local: Duration,
    /// For daemons reached over SSH. Long in every mode: to them, a sleeping computer looks
    /// like a server that is gone.
    pub(crate) ssh: Duration,
}

impl OrphanTimeouts {
    /// The same limit for every device.
    pub(crate) fn uniform(limit: Duration) -> Self {
        Self {
            local: limit,
            ssh: limit,
        }
    }
}

/// How long a local stop or removal may take before it counts as failed and is retried.
const LOCAL_REMOTE_JOB_TIMEOUT: Duration = Duration::from_secs(60);

/// Process-wide inputs every managed agent session needs besides its own `agents.json` row.
///
/// Built once by server startup and stored in the HTTP state, so create/update routes
/// register supervisors exactly like startup does.
#[derive(Clone)]
pub(crate) struct ManagedLauncher {
    /// This server's listener, which managed daemons connect to.
    server: redoor_core::config::LocalServerEndpoint,
    /// This server's identity key, which every daemon is told to insist on.
    server_key: IdentityPublicKey,
    /// Keys the daemons reported, by which they are recognized when they reconnect.
    agent_keys: ManagedAgentKeys,
    /// Per-user accounts supplying each device's owning user's `agent_token`.
    accounts: UserAccountStore,
    /// Data directory paths for locating per-user SSH key stores.
    paths: AppPaths,
    /// Process-wide `authorized_keys` lock shared across per-user SSH key stores.
    ssh_authorized_keys_lock: Arc<tokio::sync::Mutex<()>>,
    /// Namespace and release cache used by local and SSH sessions.
    provision: crate::ssh::ProvisionContext,
    /// Orphan limits passed to the daemons.
    orphan_timeouts: OrphanTimeouts,
    /// What the server keeps about each SSH device across cycles, shared between its
    /// session closure and the stop and removal jobs.
    ssh_devices: Arc<Mutex<HashMap<AgentKey, Arc<ManagedSshDevice>>>>,
}

impl ManagedLauncher {
    /// Captures the listener, account store, provisioning context and orphan limits shared
    /// by every managed agent.
    pub(crate) fn new(
        server: redoor_core::config::LocalServerEndpoint,
        server_key: IdentityPublicKey,
        accounts: UserAccountStore,
        paths: AppPaths,
        ssh_authorized_keys_lock: Arc<tokio::sync::Mutex<()>>,
        provision: crate::ssh::ProvisionContext,
        orphan_timeouts: OrphanTimeouts,
    ) -> Self {
        Self {
            server,
            server_key,
            agent_keys: ManagedAgentKeys::new(paths.clone()),
            accounts,
            paths,
            ssh_authorized_keys_lock,
            provision,
            orphan_timeouts,
            ssh_devices: Arc::default(),
        }
    }

    /// Registers configured inventory and supervisors for `owner`, all stopped. No device is
    /// started on the user's behalf; a local daemon that outlived the last server process
    /// reconnects and is adopted (see [`crate::watchdog::WatchdogHandle::mark_connected`]).
    pub(crate) async fn register_all(
        &self,
        owner: &str,
        configs: &[AgentConfig],
        registry: &WatchdogRegistry,
        router: &RouterHandle,
    ) -> Result<()> {
        log!(
            Level::Info,
            "Registering {} managed agent(s) for user '{}'",
            configs.len(),
            owner
        );
        for config in configs.iter().cloned() {
            self.register(owner, config, registry, router).await?;
        }
        Ok(())
    }

    /// Registers one newly persisted agent for `owner` without disturbing existing supervisors
    /// or connections.
    pub(crate) async fn register(
        &self,
        owner: &str,
        config: AgentConfig,
        registry: &WatchdogRegistry,
        router: &RouterHandle,
    ) -> Result<AgentId> {
        let agent_id = config.id().cloned().ok_or_else(|| {
            anyhow::anyhow!(
                "Managed agent '{}' has no device id; restart the server to assign one",
                config.effective_name()
            )
        })?;
        let key = AgentKey::new(owner, agent_id.clone());
        let name = config.effective_name();
        let default_directory = configured_directory(&config);
        // Both local and SSH entries are user-owned, so the UI can edit either kind.
        let configuration_editable = true;
        let ssh_target = match &config {
            AgentConfig::SshBacked(config) => Some(config.target.clone()),
            AgentConfig::Local(_) => None,
        };
        let callback = lifecycle_projection(router.clone(), key.clone());
        spawn_supervisor(
            key.watchdog_key(),
            self.spawn_fn(&key, config),
            registry,
            callback,
            supersede_projection(router.clone(), key.clone()),
            self.daemon_identity(&key).await?,
        )?;
        router
            .request(|reply| {
                RouterMsg::RegisterManagedAgent(RegisterManagedAgentRequest {
                    agent_id: key,
                    name,
                    default_directory,
                    configuration_editable,
                    ssh_target,
                    reply,
                })
            })
            .await
            .map_err(|error| anyhow::anyhow!("Failed to register managed inventory: {error}"))?;
        Ok(agent_id)
    }

    /// What the server remembers about the key of `agent`'s daemon.
    async fn daemon_identity(&self, agent: &AgentKey) -> Result<DaemonIdentity> {
        let known = self.agent_keys.get(agent).await?;
        let keys = self.agent_keys.clone();
        let agent = agent.clone();
        let store = Arc::new(move |key| {
            let keys = keys.clone();
            let agent = agent.clone();
            let stored = async move {
                // The running server knows the key either way; only a daemon that reconnects
                // after a server restart would have to wait for the user to start its device.
                if let Err(error) = keys.set(&agent, key).await {
                    redoor_core::log_failure!(
                        Level::Error,
                        "Failed to store a managed agent's identity key: agent={}, error={:#}",
                        agent,
                        error
                    );
                }
            };
            Box::pin(stored) as futures_util::future::BoxFuture<'static, ()>
        });
        Ok(DaemonIdentity { known, store })
    }

    /// Forgets the key of a deleted or changed device, whose next daemon may run elsewhere.
    pub(crate) async fn forget_daemon_key(&self, agent: &AgentKey) -> Result<()> {
        self.agent_keys.forget(agent).await
    }

    /// The namespace a device's daemon runs in.
    fn namespace(&self, agent_id: &AgentId) -> String {
        format!("{}-{}", self.provision.app_name, agent_id)
    }

    /// The payload of one cycle, before the transport fills in the connect address.
    fn launch(
        &self,
        token: String,
        agent_id: &AgentId,
        name: String,
        home: Option<String>,
        orphan_timeout: Duration,
        request: &CycleRequest,
    ) -> ManagedLaunch {
        ManagedLaunch {
            token,
            server_key: self.server_key,
            agent_id: agent_id.clone(),
            name,
            server_url: self.server.agent_ws_url(),
            insecure_tls: self.server.tls,
            home,
            connect: ManagedConnect::Tcp(self.server.authority()),
            orphan_timeout: orphan_timeout.as_secs().max(1),
            replace: request.replace,
            server_connected: request.server_connected,
        }
    }

    /// The SSH device state of `agent`, created on first use.
    fn ssh_device(&self, agent: &AgentKey) -> Arc<ManagedSshDevice> {
        self.ssh_devices
            .lock()
            .expect("ssh device state poisoned")
            .entry(agent.clone())
            .or_insert_with(|| Arc::new(ManagedSshDevice::new(self.namespace(&agent.id))))
            .clone()
    }

    /// Returns a provisioning context scoped to `owner`'s SSH key store.
    fn provision_for(&self, owner: &str) -> Result<crate::ssh::ProvisionContext, std::io::Error> {
        let ssh_keys = crate::ssh::keys::SshKeyStore::for_user(
            &self.paths,
            owner,
            self.ssh_authorized_keys_lock.clone(),
        )
        .map_err(|error| std::io::Error::other(error.to_string()))?;
        Ok(self.provision.with_ssh_keys(ssh_keys))
    }

    /// Builds the session closure for one agent config.
    fn spawn_fn(&self, agent: &AgentKey, config: AgentConfig) -> SpawnFn {
        match config {
            AgentConfig::Local(config) => self.local_spawn_fn(agent.clone(), config),
            AgentConfig::SshBacked(config) => self.ssh_backed_spawn_fn(agent, config),
        }
    }

    /// Runs `redoor agent managed` from the server's own binary, which after `redoor upgrade`
    /// is the upgraded file the restarted server will run too.
    fn local_spawn_fn(&self, agent: AgentKey, config: LocalAgentConfig) -> SpawnFn {
        let launcher = self.clone();
        SpawnFn::new(move |request| {
            let launcher = launcher.clone();
            let config = config.clone();
            let agent = agent.clone();
            async move { launcher.start_local_session(&agent, &config, request).await }
        })
    }

    /// Starts one local session and reads its report.
    async fn start_local_session(
        &self,
        agent: &AgentKey,
        config: &LocalAgentConfig,
        request: CycleRequest,
    ) -> Result<ManagedSession, SpawnError> {
        let token = self
            .accounts
            .ensure_agent_token(&agent.owner)
            .await
            .map_err(|error| {
                SpawnError::Spawn(std::io::Error::other(format!(
                    "failed to resolve agent token for '{}': {error}",
                    agent.owner
                )))
            })?;
        let name = config.name.clone().unwrap_or_else(default_local_agent_name);
        let launch = self.launch(
            token,
            &agent.id,
            name,
            config.home.clone(),
            self.orphan_timeouts.local,
            &request,
        );
        let mut command = self.local_command(&agent.id, None)?;
        // Dropping the child kills the session, which never touches the daemon.
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        request
            .status
            .report("Ensuring the local agent daemon runs");
        let mut child = command.spawn().map_err(|error| {
            SpawnError::Spawn(std::io::Error::other(format!(
                "failed to start the local agent session: {error}"
            )))
        })?;
        let mut stdin = child.stdin.take().expect("session stdin is piped");
        request.daemon_may_run.mark();
        let written = stdin.write_all(launch.to_line().as_bytes()).await;
        // The pipe stays open: its end is how the session learns that the server dropped it.
        child.stdin = Some(stdin);
        match crate::managed_session::read_report(&mut child).await {
            Ok(daemon) => Ok(ManagedSession { child, daemon }),
            Err(error) => {
                let mut message = error.message("Agent session");
                if let Err(write) = written {
                    message.push_str(&format!("\nSending the launch payload failed: {write}"));
                }
                Err(SpawnError::Ensure(message))
            }
        }
    }

    /// `redoor --app-name <namespace> agent managed [flag]` from the server's binary, marked
    /// managed so `redoor upgrade` leaves it to the server.
    fn local_command(
        &self,
        agent_id: &AgentId,
        flag: Option<&str>,
    ) -> Result<tokio::process::Command, SpawnError> {
        let bin = redoor_core::executable::current().map_err(|error| {
            SpawnError::Spawn(std::io::Error::other(format!(
                "Failed to determine redoor binary path: {error}"
            )))
        })?;
        let mut command = tokio::process::Command::new(&bin);
        command
            .env_remove(redoor_core::process::DETACHED_ENV)
            .env_remove(redoor_core::process::AGENT_TOKEN_ENV)
            .env(redoor_core::process::MANAGED_AGENT_ENV, "1")
            .arg("--app-name")
            .arg(self.namespace(agent_id))
            .arg("agent")
            .arg("managed");
        if let Some(flag) = flag {
            command.arg(flag);
        }
        Ok(command)
    }

    /// Every SSH cycle re-runs sniff and install so a restart cannot hide behind a previous
    /// prepare.
    fn ssh_backed_spawn_fn(&self, agent: &AgentKey, config: SshBackedAgentConfig) -> SpawnFn {
        log!(
            Level::Debug,
            "Creating managed SSH session closure: agent={}, target={}, ssh_server_port={}, name={:?}, install_dir={:?}, callback_url={:?}, username={:?}",
            agent,
            config.target,
            config
                .ssh_port
                .map(|port| port.to_string())
                .unwrap_or_else(|| "ssh-config".to_string()),
            config.name,
            config.install_dir,
            config.callback_url,
            config.username
        );
        let config = Arc::new(config);
        let device = self.ssh_device(agent);
        let agent = agent.clone();
        let launcher = self.clone();
        SpawnFn::new(move |request| {
            let launcher = launcher.clone();
            let config = config.clone();
            let device = device.clone();
            let agent = agent.clone();
            async move {
                let token = launcher
                    .accounts
                    .ensure_agent_token(&agent.owner)
                    .await
                    .map_err(|error| {
                        SpawnError::Spawn(std::io::Error::other(format!(
                            "failed to resolve agent token for '{}': {error}",
                            agent.owner
                        )))
                    })?;
                let provision = launcher
                    .provision_for(&agent.owner)
                    .map_err(SpawnError::Spawn)?;
                let name = AgentConfig::SshBacked((*config).clone()).effective_name();
                // SSH devices open the remote user's home, which only the daemon knows.
                let launch = launcher.launch(
                    token,
                    &agent.id,
                    name,
                    None,
                    launcher.orphan_timeouts.ssh,
                    &request,
                );
                provision
                    .start_managed(
                        &config,
                        launcher.server,
                        launch,
                        &device,
                        &request.status,
                        &request.daemon_may_run,
                    )
                    .await
                    .map_err(SpawnError::Provision)
            }
        })
        .with_process_name("SSH process")
    }

    /// Prepares `action` on the daemon of `config`'s device for `owner`.
    ///
    /// Called before the device's held SSH key is released, so an encrypted key is captured
    /// with the job. Returns `None` (logged) when the device cannot be reached with its
    /// current credentials; its daemon then ends at the orphan limit, or through its
    /// connection when it has one.
    pub(crate) async fn remote_job(
        &self,
        owner: &str,
        config: &AgentConfig,
        action: ManagedRemoteAction,
    ) -> Option<RemoteJob> {
        let agent_id = config.id()?.clone();
        let key = AgentKey::new(owner, agent_id.clone());
        match config {
            AgentConfig::Local(_) => {
                let launcher = self.clone();
                Some(Arc::new(move || {
                    let launcher = launcher.clone();
                    let agent_id = agent_id.clone();
                    Box::pin(async move { launcher.run_local_action(&agent_id, action).await })
                }))
            }
            AgentConfig::SshBacked(ssh) => {
                let provision = match self.provision_for(owner) {
                    Ok(provision) => provision,
                    Err(error) => {
                        log!(
                            Level::Warning,
                            "Cannot prepare SSH key store for remote job: agent={}, error={}",
                            key,
                            error
                        );
                        return None;
                    }
                };
                match provision
                    .managed_remote_job(ssh, self.ssh_device(&key), action)
                    .await
                {
                    Ok(job) => Some(job),
                    Err(error) => {
                        log!(
                            Level::Warning,
                            "Cannot reach the device to stop its daemon; it ends at the orphan limit: agent={}, error={}",
                            key,
                            error
                        );
                        None
                    }
                }
            }
        }
    }

    /// Runs `redoor agent managed --stop` or `--remove` for a local device.
    async fn run_local_action(
        &self,
        agent_id: &AgentId,
        action: ManagedRemoteAction,
    ) -> Result<(), String> {
        let command = self
            .local_command(agent_id, Some(action.flag()))
            .map_err(|error| error.user_message())?;
        Self::run_local_stop(command).await
    }

    /// Stops a local device's daemon with everything its terminals run, by force once `grace`
    /// has passed, because nothing may outlive the desktop app.
    pub(crate) async fn kill_local(
        &self,
        agent_id: &AgentId,
        grace: Duration,
    ) -> Result<(), String> {
        let mut command = self
            .local_command(agent_id, Some(ManagedRemoteAction::Stop.flag()))
            .map_err(|error| error.user_message())?;
        command.arg("--kill-after").arg(grace.as_secs().to_string());
        Self::run_local_stop(command).await
    }

    /// Runs a command that stops a local daemon and turns its failure into a message.
    async fn run_local_stop(mut command: tokio::process::Command) -> Result<(), String> {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let output = tokio::time::timeout(LOCAL_REMOTE_JOB_TIMEOUT, command.output())
            .await
            .map_err(|_| "Stopping the local agent daemon timed out".to_string())?
            .map_err(|error| format!("Failed to stop the local agent daemon: {error}"))?;
        if output.status.success() {
            return Ok(());
        }
        Err(format!(
            "Stopping the local agent daemon failed with {}: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// Forwards supervisor snapshots to the router in order without blocking the supervisor.
fn lifecycle_projection(router: RouterHandle, agent_id: AgentKey) -> SnapshotCallback {
    let (snapshot_sender, mut snapshot_receiver) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some(snapshot) = snapshot_receiver.recv().await {
            if router
                .send_async(RouterMsg::ApplyManagedLifecycle(
                    ApplyManagedLifecycleRequest {
                        agent_id: agent_id.clone(),
                        snapshot,
                        evict_existing: false,
                        reply: None,
                    },
                ))
                .await
                .is_err()
            {
                break;
            }
        }
    });
    Arc::new(move |snapshot| {
        let _ = snapshot_sender.send(snapshot);
    })
}

/// Ends a connection the supervisor found not to be the reported daemon.
fn supersede_projection(router: RouterHandle, agent_id: AgentKey) -> SupersedeCallback {
    Arc::new(move |socket_id| {
        let router = router.clone();
        let agent_id = agent_id.clone();
        tokio::spawn(async move {
            let _ = router
                .send_async(RouterMsg::SupersedeManagedConnection {
                    agent_id,
                    socket_id,
                })
                .await;
        });
    })
}

/// Extracts only the configured browser directory. SSH devices have none: they open the
/// remote user's home, which is unknown until the daemon connects.
fn configured_directory(config: &AgentConfig) -> Option<String> {
    match config {
        AgentConfig::Local(config) => config.home.clone(),
        AgentConfig::SshBacked(_) => None,
    }
}
