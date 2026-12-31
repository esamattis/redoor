//! Atomic retry control for a managed agent's current startup attempt.

use crate::http::access::ResolvedDevice;
use axum::{Json, extract::State as AxumState};
use redoor_protocol::api::agents::{RetryAgentStartRequest, RetryAgentStartResponse};

use super::{agents::current_agent_snapshot, error::ApiError, state::ServerState};

/// Route: `POST /api/v1/agents/{agent}/retry-start` replaces one managed startup attempt.
///
/// Like Start, a device with a vault-encrypted SSH key the server does not hold needs the
/// key's file key, or the retry fails at once with `ssh_key_locked`: retrying without the
/// key would only end in the same wait for it.
pub(crate) async fn retry_agent_start_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
    request: Option<Json<RetryAgentStartRequest>>,
) -> Result<Json<RetryAgentStartResponse>, ApiError> {
    let request = request.map(|Json(request)| request).unwrap_or_default();
    // Configuration replacement and lifecycle controls must resolve against one supervisor identity.
    let edit = state.lock_devices().await;
    edit.managed_device(&agent_id).await?;
    edit.unlock_for_start(&agent_id, request.ssh_key_file_key.as_deref())
        .await?;
    edit.retry_start(&agent_id).await?;
    Ok(Json(RetryAgentStartResponse {
        agent: current_agent_snapshot(&state, &agent_id).await?,
    }))
}
