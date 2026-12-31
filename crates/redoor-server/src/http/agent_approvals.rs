//! REST routes with which a user decides which agents may connect, scoped to the signed-in user.

use axum::{
    Extension, Json,
    extract::{Path, State as AxumState},
    http::{HeaderMap, StatusCode},
};
use redoor_core::log;
use redoor_protocol::api::agent_approvals::AgentApprovalsResponse;
use redoor_protocol::wire::log::Level;

use super::{
    access::Principal, error::ApiError, state::ServerState,
    tokens::handlers::validate_mutation_origin,
};
use crate::agent_approvals::ApprovalError;

impl From<ApprovalError> for ApiError {
    /// An id that is gone, such as an agent that stopped asking, is an ordinary `404`.
    fn from(error: ApprovalError) -> Self {
        match error {
            ApprovalError::Unknown => Self::not_found(error.to_string()),
            ApprovalError::Storage(_) => Self::internal(error.to_string()),
        }
    }
}

/// Route: `GET /api/v1/agent-approvals`
///
/// The agents waiting for a decision and every stored decision.
pub(crate) async fn list_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<AgentApprovalsResponse>, ApiError> {
    let approvals = state.agent_approvals.list(principal.owner()).await;
    Ok(Json(approvals.map_err(ApprovalError::Storage)?))
}

/// Route: `POST /api/v1/agent-approvals/{id}/approve`
///
/// Lets a waiting or denied agent in; it connects with its next attempt.
pub(crate) async fn approve_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    validate_mutation_origin(&headers)?;
    state
        .agent_approvals
        .approve(principal.owner(), &id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Route: `POST /api/v1/agent-approvals/{id}/deny`
///
/// Refuses a waiting agent and remembers it.
pub(crate) async fn deny_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    validate_mutation_origin(&headers)?;
    state.agent_approvals.deny(principal.owner(), &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Route: `DELETE /api/v1/agent-approvals/{id}`
///
/// Forgets a decision; an approved agent is disconnected and has to ask again.
pub(crate) async fn remove_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    validate_mutation_origin(&headers)?;
    state.agent_approvals.remove(principal.owner(), &id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Route: `POST /api/v1/agent-token/rotate`
///
/// Replaces the user's agent token after it leaked. Connections that are up stay up; every
/// standalone agent and relay needs the new token before it can connect again, and managed
/// devices get it the next time the server starts a session to them.
pub(crate) async fn rotate_token_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    validate_mutation_origin(&headers)?;
    let rotated = async {
        let token = redoor_core::config::generate_agent_token()?;
        state
            .accounts
            .set_account_token(principal.owner(), token)
            .await
    }
    .await;
    rotated.map_err(|error| {
        ApiError::internal(format!("Failed to rotate the agent token: {error:#}"))
    })?;
    log!(
        Level::Info,
        "Rotated the agent token: owner={}",
        principal.owner()
    );
    Ok(StatusCode::NO_CONTENT)
}
