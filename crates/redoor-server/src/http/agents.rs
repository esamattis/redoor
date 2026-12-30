//! REST endpoints for agent inventory, details and process lifecycle (start, shutdown,
//! restart), plus the per-agent filesystem routes in its submodules.

use crate::actors;
use crate::http::access::ResolvedDevice;
use crate::workspaces::AgentKey;
use axum::{Extension, Json, extract::State as AxumState, http::StatusCode};
use redoor_protocol::api::{
    agents::{
        AgentDetailsResponse, AgentInfoResponse, AgentListResponse, ShutdownAgentResponse,
        StartAgentRequest, StartAgentResponse,
    },
    server::RestartResponse,
};

use super::{access::Principal, agent_client::Restart, error::ApiError, state::ServerState};
use crate::watchdog::WatchdogHandle;

mod accounts;
mod chmod;
mod chown;
mod content_grep;
mod directory_size;
mod files;
mod line_excerpts;
mod open_path;
pub(crate) mod upgrade;

pub(crate) use accounts::accounts_handler;
pub(crate) use chmod::chmod_path_handler;
pub(crate) use chown::chown_path_handler;
pub(crate) use content_grep::{content_grep_handler, content_grep_stream_handler};
pub(crate) use directory_size::directory_size_handler;
pub(crate) use files::{
    echo_agent_handler, file_search_agent_handler, file_search_stream_handler, ls_agent_handler,
    metadata_agent_handler,
};
pub(crate) use line_excerpts::line_excerpts_handler;
pub(crate) use open_path::open_path_agent_handler;
pub(crate) use upgrade::{
    agent_upgrade_status_handler, dismiss_agent_upgrade_handler, upgrade_agent_handler,
};

/// Loads and sorts retained inventory for `owner` so every client receives stable ordering.
pub(super) async fn list_agent_snapshots(
    state: &ServerState,
    owner: &str,
) -> Result<Vec<AgentInfoResponse>, ApiError> {
    let mut agents = state
        .agents
        .inventory(owner)
        .await?
        .into_iter()
        .map(AgentInfoResponse::from)
        .collect::<Vec<_>>();
    agents.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok(agents)
}

/// Route: `GET /api/v1/agents` returns configured, connected, and previously seen agents,
/// limited to the devices an access token may see.
pub(crate) async fn list_agents_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<AgentListResponse>, ApiError> {
    let agents = list_agent_snapshots(&state, principal.owner())
        .await?
        .into_iter()
        .filter(|agent| principal.can_see(&agent.id))
        .collect();
    Ok(Json(AgentListResponse { agents }))
}

/// Finds one retained inventory record while preserving unknown/unmanaged distinctions.
pub(super) async fn managed_agent_snapshot(
    state: &ServerState,
    agent_id: &AgentKey,
) -> Result<AgentInfoResponse, ApiError> {
    let agent = list_agent_snapshots(state, agent_id.owner())
        .await?
        .into_iter()
        .find(|agent| agent.id == agent_id.id)
        .ok_or_else(|| ApiError::not_found(format!("Agent not found: {}", agent_id.id)))?;
    if !agent.managed {
        return Err(ApiError::conflict(format!(
            "Agent is external and cannot be managed: {}",
            agent_id.id
        )));
    }
    Ok(agent)
}

/// Returns the supervisor of a managed inventory record.
///
/// Inventory and registry are updated together, so a miss means server state is
/// inconsistent rather than that the client asked for something unknown.
pub(super) fn managed_watchdog(
    state: &ServerState,
    agent: &AgentKey,
) -> Result<WatchdogHandle, ApiError> {
    state
        .watchdog_registry
        .lookup(&agent.watchdog_key())
        .ok_or_else(|| ApiError::internal(format!("Managed supervisor unavailable: {}", agent.id)))
}

/// Waits until the router has projected a control snapshot and completed socket cleanup.
pub(super) async fn apply_managed_snapshot(
    state: &ServerState,
    agent_id: AgentKey,
    snapshot: crate::watchdog::WatchdogSnapshot,
) -> Result<(), ApiError> {
    apply_managed_snapshot_with_eviction(state, agent_id, snapshot, false).await
}

/// Fences retry against the router's old socket before a replacement can register.
pub(super) async fn evict_managed_snapshot(
    state: &ServerState,
    agent_id: AgentKey,
    snapshot: crate::watchdog::WatchdogSnapshot,
) -> Result<(), ApiError> {
    apply_managed_snapshot_with_eviction(state, agent_id, snapshot, true).await
}

/// Projects one lifecycle snapshot with optional retry-specific connection cleanup.
async fn apply_managed_snapshot_with_eviction(
    state: &ServerState,
    agent_id: AgentKey,
    snapshot: crate::watchdog::WatchdogSnapshot,
    evict_existing: bool,
) -> Result<(), ApiError> {
    state
        .router_ref
        .request(|reply| {
            actors::router::RouterMsg::ApplyManagedLifecycle(
                actors::router::ApplyManagedLifecycleRequest {
                    agent_id,
                    snapshot,
                    evict_existing,
                    reply: Some(reply),
                },
            )
        })
        .await
        .map_err(|error| ApiError::internal(format!("Failed to update managed inventory: {error}")))
}

/// Re-reads the sorted inventory row of one agent after a lifecycle change.
pub(super) async fn current_agent_snapshot(
    state: &ServerState,
    agent_id: &AgentKey,
) -> Result<AgentInfoResponse, ApiError> {
    list_agent_snapshots(state, agent_id.owner())
        .await?
        .into_iter()
        .find(|agent| agent.id == agent_id.id)
        .ok_or_else(|| {
            ApiError::internal(format!("Managed inventory disappeared: {}", agent_id.id))
        })
}

/// Route: `POST /api/v1/agents/{agent}/start` accepts desired-running without waiting for connection.
///
/// A device with a vault-encrypted SSH key needs its file key in the optional body, unless
/// the server already holds the key; otherwise the start fails at once with
/// `ssh_key_locked`, before the watchdog is touched.
pub(crate) async fn start_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
    request: Option<Json<StartAgentRequest>>,
) -> Result<Json<StartAgentResponse>, ApiError> {
    let request = request.map(|Json(request)| request).unwrap_or_default();
    redoor_core::log!(
        redoor_protocol::wire::log::Level::Info,
        "Device start requested: device={agent_id}"
    );
    // Configuration edits hold this lock through shutdown and runtime replacement, so a
    // delayed tab start cannot land behind shutdown and revive the old supervisor.
    let _edit_guard = state.config_edit_lock.lock().await;
    let mut snapshot = managed_agent_snapshot(&state, &agent_id).await?;
    let watchdog = managed_watchdog(&state, &agent_id)?;
    let was_running = watchdog.snapshot().desired_running;
    super::ssh_keys::unlock_for_start(&state, &agent_id, request.ssh_key_file_key.as_deref())
        .await?;
    if let Err(error) = watchdog.start().await {
        // A device that did not start must not keep a key unlocked for token starts.
        if !was_running {
            state.held_ssh_keys.release(&agent_id.id);
        }
        return Err(error.into());
    }
    let lifecycle = watchdog.snapshot();
    apply_managed_snapshot(&state, agent_id.clone(), lifecycle.clone()).await?;
    snapshot.status = lifecycle.status;
    snapshot.connection_issue = lifecycle.connection_issue;
    snapshot.provisioning_status = lifecycle.provisioning_status;
    snapshot.last_failed_attempt = lifecycle.last_failed_attempt;
    if snapshot.status != redoor_protocol::api::agents::AgentConnectionStatus::Connected {
        snapshot.connected_at = None;
    }
    Ok(Json(StartAgentResponse { agent: snapshot }))
}

/// Route: `POST /api/v1/agents/{agent}/shutdown` waits for owned child cleanup with a bound.
pub(crate) async fn shutdown_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
) -> Result<Json<ShutdownAgentResponse>, ApiError> {
    redoor_core::log!(
        redoor_protocol::wire::log::Level::Info,
        "Device stop requested: device={agent_id}"
    );
    // Configuration replacement also mutates this supervisor; sharing the lock prevents
    // shutdown from racing a persist-then-register and reviving the outgoing identity.
    let _edit_guard = state.config_edit_lock.lock().await;
    let _snapshot = managed_agent_snapshot(&state, &agent_id).await?;
    let watchdog = managed_watchdog(&state, &agent_id)?;
    stop_managed_device(&state, &agent_id, &watchdog).await?;
    apply_managed_snapshot(&state, agent_id.clone(), watchdog.snapshot()).await?;
    Ok(Json(ShutdownAgentResponse {
        agent: current_agent_snapshot(&state, &agent_id).await?,
    }))
}

/// Stops a managed device: drops its session and stops its daemon on the device.
///
/// The daemon stop is prepared first, with the device's current credentials, because the
/// device's held SSH key is released next: a stopped device must be unlocked again by the
/// next browser Start, and later reconnect attempts of the stopping cycle find it locked. The
/// prepared stop keeps its own copy of the key until it finishes or gives up.
pub(crate) async fn stop_managed_device(
    state: &ServerState,
    agent_id: &AgentKey,
    watchdog: &WatchdogHandle,
) -> Result<(), ApiError> {
    let stop = match super::agent_configuration::find_configured_agent(state, agent_id).await? {
        Some(config) => {
            state
                .launcher
                .remote_job(
                    agent_id.owner(),
                    &config,
                    crate::ssh::ManagedRemoteAction::Stop,
                )
                .await
        }
        None => None,
    };
    state.held_ssh_keys.release(&agent_id.id);
    tokio::time::timeout(std::time::Duration::from_secs(10), watchdog.shutdown(stop))
        .await
        .map_err(|_| {
            ApiError::status(
                StatusCode::GATEWAY_TIMEOUT,
                format!("Timed out shutting down managed agent: {agent_id}"),
            )
        })??;
    Ok(())
}

/// Route: `GET /api/v1/agents/{agent}`
pub(crate) async fn get_agent_details_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
) -> Result<Json<AgentDetailsResponse>, ApiError> {
    let details = state.agents.agent_details(&agent_id).await?;
    if details.name.is_empty() {
        return Err(ApiError::not_found(format!(
            "Agent not found: {}",
            agent_id.id
        )));
    }
    Ok(Json(details))
}

/// Route: `POST /api/v1/agents/{agent}/restart` restarts the agent process.
///
/// A standalone agent execs itself in place. A managed daemon cannot (its stdin is closed
/// and exec would release its lock), so its supervisor replaces it in a new cycle instead.
pub(crate) async fn restart_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
) -> Result<Json<RestartResponse>, ApiError> {
    redoor_core::log!(
        redoor_protocol::wire::log::Level::Info,
        "Device restart requested: device={agent_id}"
    );
    if let Some(watchdog) = state.watchdog_registry.lookup(&agent_id.watchdog_key()) {
        watchdog.restart().await?;
        return Ok(Json(RestartResponse { restarting: true }));
    }
    state.agents.call(&agent_id, Restart {}).await?;
    Ok(Json(RestartResponse { restarting: true }))
}
