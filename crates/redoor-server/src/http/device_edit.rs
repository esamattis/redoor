//! Changes to managed devices, which only one request may make at a time.
//!
//! A change touches several stores that must stay in step: the user's `agents.json`, the
//! watchdog registry, the router's inventory and the held SSH keys. [`DeviceEdit`] is the
//! only way to start, stop or reconfigure a managed device, so no route can forget the lock.

use std::time::Duration;

use axum::http::StatusCode;
use redoor_core::config::AgentConfig;
use redoor_protocol::api::agents::{AgentConnectionStatus, AgentInfoResponse};
use redoor_protocol::ids::AgentId;

use super::agent_configuration::{find_configured_agent, internal_error};
use super::agents::{apply_managed_snapshot, evict_managed_snapshot, managed_agent_snapshot};
use super::{error::ApiError, state::ServerState};
use crate::actors::router::{RouterMsg, UnregisterManagedAgentRequest};
use crate::watchdog::{DeviceControl, RemoteJob, WatchdogHandle, WatchdogSnapshot};
use crate::workspaces::AgentKey;

/// How long a supervisor may take to acknowledge a command. Bounded because the lock is held
/// meanwhile: a wedged supervisor must not freeze every lifecycle and configuration route.
const ACKNOWLEDGE_TIMEOUT: Duration = Duration::from_secs(10);

/// Proves that no other request changes managed devices, and holds the operations that need
/// it.
///
/// Its methods must never call [`ServerState::lock_devices`], which would wait for itself.
/// Locks may be taken in this order only: a device's SSH key operation, this one, then the
/// stores' own locks.
pub(crate) struct DeviceEdit<'a> {
    pub(super) state: &'a ServerState,
    /// What the watchdog, the held keys and the device store ask for before they change.
    pub(super) control: DeviceControl,
}

impl ServerState {
    /// Waits until no other request changes managed devices and returns the right to do so.
    pub(crate) async fn lock_devices(&self) -> DeviceEdit<'_> {
        DeviceEdit {
            state: self,
            control: self.device_control.lock().await,
        }
    }
}

impl DeviceEdit<'_> {
    /// Resolves a managed device and its supervisor. Done under the lock, because an edit
    /// replaces the supervisor and a handle resolved earlier could be the outgoing one.
    ///
    /// Inventory and registry are updated together, so a missing supervisor means server state
    /// is inconsistent rather than that the client asked for something unknown.
    pub(crate) async fn managed_device(
        &self,
        agent: &AgentKey,
    ) -> Result<(AgentInfoResponse, WatchdogHandle), ApiError> {
        let snapshot = managed_agent_snapshot(self.state, agent).await?;
        let watchdog = self
            .state
            .watchdog_registry
            .lookup(&agent.watchdog_key())
            .ok_or_else(|| {
                ApiError::internal(format!("Managed supervisor unavailable: {}", agent.id))
            })?;
        Ok((snapshot, watchdog))
    }

    /// Accepts desired-running for a managed device without waiting for its connection.
    pub(crate) async fn start(&self, agent: &AgentKey) -> Result<WatchdogSnapshot, ApiError> {
        let (_, watchdog) = self.managed_device(agent).await?;
        let was_running = watchdog.snapshot().desired_running;
        if let Err(error) = watchdog.start(&self.control).await {
            // A device that did not start must not keep a key unlocked for token starts.
            if !was_running {
                self.state.held_ssh_keys.release(&self.control, &agent.id);
            }
            return Err(error.into());
        }
        let lifecycle = watchdog.snapshot();
        apply_managed_snapshot(self.state, agent.clone(), lifecycle.clone()).await?;
        Ok(lifecycle)
    }

    /// Stops a managed device: drops its session and stops its daemon on the device.
    ///
    /// The daemon stop is prepared first, with the device's current credentials, because the
    /// device's held SSH key is released next: a stopped device must be unlocked again by the
    /// next browser Start, and later reconnect attempts of the stopping cycle find it locked.
    /// The prepared stop keeps its own copy of the key until it finishes or gives up.
    pub(crate) async fn stop(&self, agent: &AgentKey) -> Result<(), ApiError> {
        self.state.refuse_built_in(agent)?;
        let (_, watchdog) = self.managed_device(agent).await?;
        let stop = match find_configured_agent(self.state, agent).await? {
            Some(config) => {
                self.state
                    .launcher
                    .remote_job(
                        agent.owner(),
                        &config,
                        crate::ssh::ManagedRemoteAction::Stop,
                    )
                    .await
            }
            None => None,
        };
        self.state.held_ssh_keys.release(&self.control, &agent.id);
        tokio::time::timeout(ACKNOWLEDGE_TIMEOUT, watchdog.shutdown(&self.control, stop))
            .await
            .map_err(|_| {
                ApiError::status(
                    StatusCode::GATEWAY_TIMEOUT,
                    format!("Timed out shutting down managed agent: {agent}"),
                )
            })??;
        apply_managed_snapshot(self.state, agent.clone(), watchdog.snapshot()).await
    }

    /// Replaces a managed device's startup attempt with a new one.
    pub(crate) async fn retry_start(&self, agent: &AgentKey) -> Result<(), ApiError> {
        let (_, watchdog) = self.managed_device(agent).await?;
        let mut retry_snapshot = watchdog.snapshot();
        retry_snapshot.status = AgentConnectionStatus::Starting;
        retry_snapshot.connection_issue = None;
        retry_snapshot.provisioning_status.clear();
        retry_snapshot.socket_id = None;
        let (retry_result, eviction_result) = tokio::join!(
            tokio::time::timeout(ACKNOWLEDGE_TIMEOUT, watchdog.retry_startup(&self.control)),
            evict_managed_snapshot(self.state, agent.clone(), retry_snapshot),
        );
        retry_result.map_err(|_| {
            ApiError::status(
                StatusCode::GATEWAY_TIMEOUT,
                format!("Timed out retrying managed agent startup: {agent}"),
            )
        })??;
        eviction_result?;
        apply_managed_snapshot(self.state, agent.clone(), watchdog.snapshot()).await
    }

    /// Settles any delayed start before persistence, while this edit blocks new starts.
    ///
    /// The device's held SSH key is dropped first: an edited, deleted or rekeyed device must be
    /// unlocked again by the next browser Start. A connected daemon ends through its connection.
    pub(super) async fn stop_for_configuration_change(
        &self,
        agent: &AgentKey,
    ) -> Result<(), ApiError> {
        self.state.held_ssh_keys.release(&self.control, &agent.id);
        let Some(watchdog) = self.state.watchdog_registry.lookup(&agent.watchdog_key()) else {
            // A retry after persist+remove must not 404 just because the supervisor is already gone.
            return Ok(());
        };
        match tokio::time::timeout(ACKNOWLEDGE_TIMEOUT, watchdog.shutdown(&self.control, None))
            .await
        {
            Ok(Ok(())) => Ok(()),
            // A dead supervisor channel means the previous attempt already tore the task down.
            Ok(Err(_)) => Ok(()),
            Err(_) => Err(ApiError::status(
                StatusCode::GATEWAY_TIMEOUT,
                format!("Timed out stopping managed agent: {agent}"),
            )),
        }
    }

    /// Registers the supervisor and inventory row of a config entry.
    pub(super) async fn register_runtime(
        &self,
        owner: &str,
        config: AgentConfig,
    ) -> Result<AgentId, ApiError> {
        self.state
            .launcher
            .register(
                owner,
                config,
                &self.state.watchdog_registry,
                &self.state.router_ref,
            )
            .await
            .map_err(internal_error)
    }

    /// Swaps the dormant supervisor and inventory row for ones built from the new entry;
    /// `cleanup` runs on the device in the background once the old supervisor is gone.
    ///
    /// The id stays the same, so a retry after a partial failure simply runs this again: removing
    /// an already removed supervisor is a no-op. The old row stays until the new one takes its
    /// place, so requests that resolve the device meanwhile still find it.
    pub(super) async fn replace_runtime(
        &self,
        agent: &AgentKey,
        config: AgentConfig,
        cleanup: Option<RemoteJob>,
    ) -> Result<(), ApiError> {
        self.remove_runtime(agent, cleanup, true).await?;
        self.register_runtime(agent.owner(), config).await?;
        Ok(())
    }

    /// Removes the dormant supervisor and retained router inventory together. A replaced or
    /// removed supervisor no longer runs the device, so its held SSH key is dropped too.
    /// `cleanup`, for a deleted device, removes its daemon and namespace in the background.
    pub(super) async fn unregister_runtime(
        &self,
        agent: &AgentKey,
        cleanup: Option<RemoteJob>,
    ) -> Result<(), ApiError> {
        self.remove_runtime(agent, cleanup, false).await
    }

    /// The common part of removing and replacing a device; see
    /// [`UnregisterManagedAgentRequest::replacing`].
    async fn remove_runtime(
        &self,
        agent: &AgentKey,
        cleanup: Option<RemoteJob>,
        replacing: bool,
    ) -> Result<(), ApiError> {
        self.state.watchdog_registry.remove_stopped(
            &self.control,
            &agent.watchdog_key(),
            cleanup,
        )?;
        self.state.held_ssh_keys.release(&self.control, &agent.id);
        self.state
            .launcher
            .forget_daemon_key(agent)
            .await
            .map_err(internal_error)?;
        self.state
            .router_ref
            .request(|reply| {
                RouterMsg::UnregisterManagedAgent(UnregisterManagedAgentRequest {
                    agent_id: agent.clone(),
                    replacing,
                    reply,
                })
            })
            .await
            .map_err(|error| {
                ApiError::internal(format!("Failed to unregister managed inventory: {error}"))
            })
    }

    /// Runs a create or rename while the router holds `name` for `agent`.
    ///
    /// The edit stops the agent and rewrites the config before the inventory row carries the
    /// new name; the reservation keeps a standalone agent from taking the name in that window,
    /// so a name in a request always points to exactly one device. The reservation is dropped
    /// afterwards either way: on success the managed row holds the name itself.
    pub(super) async fn with_name_reserved<T>(
        &self,
        agent: &AgentKey,
        name: &str,
        operation: impl Future<Output = Result<T, ApiError>>,
    ) -> Result<T, ApiError> {
        let reserved = self
            .state
            .router_ref
            .request(|reply| RouterMsg::ReserveName {
                agent_id: agent.clone(),
                name: name.to_string(),
                reply,
            })
            .await?;
        if let Err(holder) = reserved {
            return Err(ApiError::conflict(format!(
                "Device name '{name}' is already used by device '{holder}'"
            )));
        }
        let result = operation.await;
        // Best effort: a stopped router has no reservations left to release.
        let _ = self
            .state
            .router_ref
            .send_async(RouterMsg::ReleaseName {
                agent_id: agent.clone(),
            })
            .await;
        result
    }
}
