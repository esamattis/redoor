//! REST endpoint for the code around known lines of an agent's files.

use crate::http::access::ResolvedDevice;
use crate::http::{error::ApiError, services::search::AgentSearch, state::ServerState};
use axum::{Json, extract::State as AxumState, response::Response};
use redoor_protocol::api::search::LineExcerptsRequest;

/// Route: `POST /api/v1/agents/{agent}/line-excerpts` answers with NDJSON `ContentGrepEvent`
/// lines, one match per wanted line, while the agent still reads. Dropping the response cancels
/// the reading.
///
/// The paths are in the body because one request covers many files.
pub(crate) async fn line_excerpts_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
    Json(request): Json<LineExcerptsRequest>,
) -> Result<Response, ApiError> {
    request.validate().map_err(ApiError::bad_request)?;
    let search = AgentSearch::excerpts(&state.router_ref, agent_id, request).await?;
    Ok(search.into_response())
}
