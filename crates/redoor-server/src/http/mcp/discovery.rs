//! MCP server capability discovery and Streamable HTTP `initialize` responses.

use serde_json::Value;

use super::{
    error::McpError,
    schema::{
        COMPATIBLE_STREAMABLE_VERSIONS, PROTOCOL_VERSION, STREAMABLE_PROTOCOL_VERSION, server_info,
        server_metadata,
    },
};

/// Shared guidance returned by both `server/discover` (`2026-07-28`) and `initialize` (`2025-*`).
const SERVER_INSTRUCTIONS: &str = "Redoor operates on the devices this access token may use: list devices, browse, read, write, search, copy, move and delete files, run commands, and start or stop managed agents. tools/list only shows the tools the token's permissions allow. Small files are read and written inline; use the redoor remote CLI for large local transfers.";

/// Advertises only tools because subscriptions and server-to-client requests are absent.
pub(super) fn result() -> Value {
    serde_json::json!({
        "resultType": "complete",
        "supportedVersions": [PROTOCOL_VERSION],
        "capabilities": { "tools": {} },
        "_meta": server_metadata(),
        "instructions": SERVER_INSTRUCTIONS,
        "ttlMs": 300000,
        "cacheScope": "private"
    })
}

/// Negotiates a Streamable HTTP (`2025-*`) protocol version without creating server session state.
pub(super) fn initialize_result(params: &Value, id: &Value) -> Result<Value, McpError> {
    let Some(object) = params.as_object() else {
        return Err(McpError::invalid_params(
            "initialize params must be an object",
            Some(id.clone()),
        ));
    };
    let requested = object
        .get("protocolVersion")
        .and_then(Value::as_str)
        .filter(|version| !version.is_empty())
        .ok_or_else(|| {
            McpError::invalid_params(
                "initialize requires a non-empty protocolVersion",
                Some(id.clone()),
            )
        })?;
    // Per MCP version negotiation: echo a supported version, or advertise our latest 2025 revision.
    let negotiated = if COMPATIBLE_STREAMABLE_VERSIONS.contains(&requested) {
        requested
    } else {
        STREAMABLE_PROTOCOL_VERSION
    };
    Ok(serde_json::json!({
        "protocolVersion": negotiated,
        "capabilities": { "tools": {} },
        "serverInfo": server_info(),
        "instructions": SERVER_INSTRUCTIONS
    }))
}
