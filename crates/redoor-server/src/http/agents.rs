//! REST endpoints for agent inventory, details and process lifecycle (start, shutdown,
//! restart), plus the per-agent filesystem routes in its submodules.

use crate::actors;
use crate::http::access::ResolvedDevice;
use crate::workspaces::AgentKey;
use axum::{Extension, Json, extract::State as AxumState};
use redoor_protocol::api::{
    agents::{
        AgentDetailsResponse, AgentInfoResponse, AgentListResponse, ShutdownAgentResponse,
        StartAgentRequest, StartAgentResponse,
    },
    server::RestartResponse,
};

use super::{access::Principal, agent_client::Restart, error::ApiError, state::ServerState};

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
        .map(|entry| {
            let mut agent = AgentInfoResponse::from(entry);
            // The router keeps inventory for every kind of server and does not know the mode.
            agent.built_in = state.is_built_in(&AgentKey::new(owner, agent.id.clone()));
            agent
        })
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
    let edit = state.lock_devices().await;
    let (mut snapshot, _) = edit.managed_device(&agent_id).await?;
    edit.unlock_for_start(&agent_id, request.ssh_key_file_key.as_deref())
        .await?;
    let lifecycle = edit.start(&agent_id).await?;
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
    let edit = state.lock_devices().await;
    edit.stop(&agent_id).await?;
    Ok(Json(ShutdownAgentResponse {
        agent: current_agent_snapshot(&state, &agent_id).await?,
    }))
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
