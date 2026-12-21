//! JSON-RPC method routing for the MCP endpoint.

use serde_json::Value;

use super::{
    discovery,
    error::McpError,
    schema::{JsonRpcRequest, WireProtocol},
    tools,
};
use crate::http::{access::Principal, state::ServerState};

/// Routes core methods for both `2025-*` Streamable HTTP and `2026-07-28` stateless requests.
pub(super) async fn request(
    state: &ServerState,
    principal: &Principal,
    request: &JsonRpcRequest,
    protocol: WireProtocol,
) -> Result<Value, McpError> {
    match (protocol, request.method.as_str()) {
        (WireProtocol::Stateless2026, "server/discover") => Ok(discovery::result()),
        (WireProtocol::Streamable2025, "initialize") => {
            discovery::initialize_result(&request.params, &request.id)
        }
        (WireProtocol::Streamable2025, "ping") => Ok(serde_json::json!({})),
        (_, "tools/list") => tools::list_result(principal, &request.params, &request.id, protocol),
        (_, "tools/call") => {
            tools::call_result(state, principal, &request.params, &request.id, protocol).await
        }
        (_, method) => Err(McpError::method_not_found(method, Some(request.id.clone()))),
    }
}
