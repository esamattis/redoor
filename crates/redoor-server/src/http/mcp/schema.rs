//! MCP protocol revision constants and shared JSON-RPC message types.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::error::McpError;

/// Published stateless MCP revision implemented by this server.
pub(crate) const PROTOCOL_VERSION: &str = "2026-07-28";
/// Primary Streamable HTTP MCP revision supported alongside `2026-07-28`.
pub(crate) const STREAMABLE_PROTOCOL_VERSION: &str = "2025-11-25";
/// Streamable HTTP revisions accepted by the stateless `2025-*` wire path.
pub(crate) const COMPATIBLE_STREAMABLE_VERSIONS: &[&str] =
    &[STREAMABLE_PROTOCOL_VERSION, "2025-06-18", "2025-03-26"];

/// Distinguishes the two MCP HTTP wire contracts served by `POST /mcp`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WireProtocol {
    /// Stateless Streamable HTTP (`2025-11-25`, plus compatible `2025-06-18` and `2025-03-26`).
    Streamable2025,
    /// Stateless per-request metadata and mirrored headers (`2026-07-28`).
    Stateless2026,
}

/// Decoded JSON-RPC message for the Streamable HTTP (`2025-*`) path.
#[derive(Debug)]
pub(super) enum StreamableMessage {
    /// A JSON-RPC request expecting a JSON-RPC response with a matching ID.
    Request(JsonRpcRequest),
    /// A JSON-RPC notification (no ID) acknowledged with HTTP 202 and an empty body.
    Notification { method: String },
}

/// A decoded JSON-RPC request keeps method parameters schema-neutral for future tool modules.
#[derive(Debug, Deserialize)]
pub(super) struct JsonRpcRequest {
    pub(super) jsonrpc: String,
    pub(super) id: Value,
    pub(super) method: String,
    #[serde(default = "empty_object")]
    pub(super) params: Value,
}

/// Defaults omitted JSON-RPC `params` to an empty object for `2025-*` clients.
fn empty_object() -> Value {
    Value::Object(Map::new())
}

/// Required stateless metadata is validated structurally on every independent request.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestMeta {
    #[serde(rename = "io.modelcontextprotocol/protocolVersion")]
    protocol_version: String,
    #[serde(rename = "io.modelcontextprotocol/clientCapabilities")]
    client_capabilities: Map<String, Value>,
    #[serde(rename = "io.modelcontextprotocol/clientInfo", default)]
    client_info: Option<ClientInfo>,
}

/// Optional identity is diagnostic only and therefore never enters authorization policy.
#[derive(Debug, Deserialize)]
struct ClientInfo {
    name: String,
    version: String,
}

/// Successful JSON-RPC responses mirror the request ID exactly.
#[derive(Debug, Serialize)]
pub(super) struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    result: Value,
}

impl JsonRpcResponse {
    /// Wraps a schema-specific result without introducing transport state.
    pub(super) fn complete(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result,
        }
    }
}

impl JsonRpcRequest {
    /// Rejects JSON-RPC responses, notifications, null IDs, and missing required metadata.
    pub(super) fn validate(value: Value) -> Result<(Self, String), McpError> {
        let id = value
            .get("id")
            .cloned()
            .filter(|id| id.is_string() || id.is_i64() || id.is_u64());
        let request: Self = serde_json::from_value(value)
            .map_err(|_| McpError::invalid_request("Invalid JSON-RPC request", id.clone()))?;
        if request.jsonrpc != "2.0"
            || request.id.is_null()
            || !(request.id.is_string() || request.id.is_i64() || request.id.is_u64())
            || request.method.is_empty()
            || !request.params.is_object()
        {
            return Err(McpError::invalid_request("Invalid JSON-RPC request", id));
        }
        let meta_value = request.params.get("_meta").cloned().ok_or_else(|| {
            McpError::invalid_params("params._meta is required", Some(request.id.clone()))
        })?;
        let meta: RequestMeta = serde_json::from_value(meta_value).map_err(|_| {
            McpError::invalid_params(
                "Protocol version and client capabilities are required in params._meta",
                Some(request.id.clone()),
            )
        })?;
        // Reading optional identity fields validates their required shape without trusting their values.
        if let Some(info) = meta.client_info
            && (info.name.is_empty() || info.version.is_empty())
        {
            return Err(McpError::invalid_params(
                "Client identity name and version must be non-empty",
                Some(request.id.clone()),
            ));
        }
        let _ = meta.client_capabilities;
        Ok((request, meta.protocol_version))
    }
}

impl StreamableMessage {
    /// Parses one Streamable HTTP (`2025-*`) JSON-RPC request or notification without requiring `_meta`.
    pub(super) fn validate(value: Value) -> Result<Self, McpError> {
        let Some(object) = value.as_object() else {
            return Err(McpError::invalid_request("Invalid JSON-RPC request", None));
        };
        let is_v2 = object.get("jsonrpc").and_then(Value::as_str) == Some("2.0");
        let method = object
            .get("method")
            .and_then(Value::as_str)
            .filter(|method| !method.is_empty());
        let Some(method) = method.filter(|_| is_v2) else {
            let id = object
                .get("id")
                .cloned()
                .filter(|id| id.is_string() || id.is_i64() || id.is_u64());
            return Err(McpError::invalid_request("Invalid JSON-RPC request", id));
        };
        let params = match object.get("params") {
            None | Some(Value::Null) => Value::Object(Map::new()),
            Some(Value::Object(map)) => Value::Object(map.clone()),
            Some(_) => {
                let id = object
                    .get("id")
                    .cloned()
                    .filter(|id| id.is_string() || id.is_i64() || id.is_u64());
                return Err(McpError::invalid_request("Invalid JSON-RPC request", id));
            }
        };
        let Some(id) = object.get("id") else {
            return Ok(Self::Notification {
                method: method.to_string(),
            });
        };
        if id.is_null() || !(id.is_string() || id.is_i64() || id.is_u64()) {
            return Err(McpError::invalid_request("Invalid JSON-RPC request", None));
        }
        Ok(Self::Request(JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: id.clone(),
            method: method.to_string(),
            params,
        }))
    }
}

/// Shared server identity reported by both `initialize` (`2025-*`) and `2026-07-28` `_meta`.
pub(super) fn server_info() -> Value {
    serde_json::json!({
        "name": "redoor",
        "version": env!("CARGO_PKG_VERSION")
    })
}

/// Reused on every `2026-07-28` result so direct first-request tool calls still identify the server.
pub(super) fn server_metadata() -> Value {
    serde_json::json!({
        "io.modelcontextprotocol/serverInfo": server_info()
    })
}
