//! Authenticated, stateless MCP HTTP endpoint supporting `2025-11-25` (Streamable HTTP)
//! and `2026-07-28`.

mod args;
mod command_output;
mod discovery;
mod dispatch;
mod error;
mod generated_schema;
mod operations;
mod output_schema;
mod results;
mod schema;
mod tools;
mod transport;

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{Extension, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::post,
};
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    limit::RequestBodyLimitLayer,
};

use super::{
    access::{Principal, bearer_token},
    state::ServerState,
    tokens::TokenStore,
};
use redoor_core::log;
use redoor_protocol::wire::log::Level;
use schema::{JsonRpcRequest, JsonRpcResponse, StreamableMessage, WireProtocol};

/// Inline JSON request cap; MCP carries no big file transfers, which belong to the remote CLI.
const REQUEST_LIMIT: usize = 256 * 1024;
/// Per-token burst budget limits accidental loops while remaining generous for MCP clients.
const REQUESTS_PER_MINUTE: usize = 120;
/// Per-token concurrency protects server control work from one MCP client.
const CONCURRENT_REQUESTS: usize = 8;

/// MCP-only state: bearer authentication against the shared token store, plus MCP's own
/// origin, rate and concurrency policy.
#[derive(Clone)]
pub(crate) struct McpState {
    tokens: TokenStore,
    allowed_origins: Arc<Vec<String>>,
    limits: Arc<Mutex<HashMap<uuid::Uuid, PrincipalLimit>>>,
    /// Retains principal-owned asynchronous work independently of HTTP request lifetimes.
    operations: operations::OperationRegistry,
}

/// Mutable limiter state is keyed by token id rather than spoofable client identity.
struct PrincipalLimit {
    requests: VecDeque<Instant>,
    concurrency: Arc<Semaphore>,
}

/// Holding the owned permit in request extensions releases capacity after response completion.
#[derive(Clone)]
struct ConcurrencyPermit(#[allow(dead_code)] Arc<OwnedSemaphorePermit>);

impl McpState {
    /// Shares the token store and explicitly configured browser origins with route middleware.
    pub(crate) async fn new(
        tokens: TokenStore,
        allowed_origins: Vec<String>,
        data_dir: &std::path::Path,
    ) -> anyhow::Result<Self> {
        Ok(Self {
            tokens,
            allowed_origins: Arc::new(allowed_origins),
            limits: Arc::new(Mutex::new(HashMap::new())),
            // A fresh directory name, so records owned by the old MCP grants are never parsed.
            operations: operations::OperationRegistry::in_directory(
                data_dir.join("mcp-operations"),
            )
            .await?,
        })
    }

    /// Applies a rolling per-minute budget and a non-blocking concurrency bound.
    async fn acquire(&self, token_id: uuid::Uuid) -> Result<ConcurrencyPermit, StatusCode> {
        let now = Instant::now();
        let semaphore = {
            let mut limits = self.limits.lock().await;
            let limit = limits.entry(token_id).or_insert_with(|| PrincipalLimit {
                requests: VecDeque::new(),
                concurrency: Arc::new(Semaphore::new(CONCURRENT_REQUESTS)),
            });
            while limit
                .requests
                .front()
                .is_some_and(|seen| now.duration_since(*seen) >= Duration::from_secs(60))
            {
                limit.requests.pop_front();
            }
            if limit.requests.len() >= REQUESTS_PER_MINUTE {
                return Err(StatusCode::TOO_MANY_REQUESTS);
            }
            limit.requests.push_back(now);
            limit.concurrency.clone()
        };
        semaphore
            .try_acquire_owned()
            .map(Arc::new)
            .map(ConcurrencyPermit)
            .map_err(|_| StatusCode::TOO_MANY_REQUESTS)
    }
}

/// Builds a separately layered route so wildcard browser CORS never reaches MCP.
pub(crate) fn router(state: ServerState) -> Router<ServerState> {
    let mcp_state = state.mcp.clone();
    let allowed_origins = mcp_state
        .allowed_origins
        .iter()
        .filter_map(|origin| HeaderValue::from_str(origin).ok())
        .collect::<Vec<_>>();
    Router::new()
        .route("/mcp", post(handler))
        .layer(RequestBodyLimitLayer::new(REQUEST_LIMIT))
        .layer(middleware::from_fn_with_state(
            mcp_state.clone(),
            authenticate,
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_migrated,
        ))
        .layer(middleware::from_fn_with_state(mcp_state, validate_origin))
        .layer(
            CorsLayer::new()
                .allow_origin(AllowOrigin::list(allowed_origins))
                .allow_methods([Method::POST])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    header::ACCEPT,
                    header::HeaderName::from_static("mcp-protocol-version"),
                    header::HeaderName::from_static("mcp-method"),
                    header::HeaderName::from_static("mcp-name"),
                ]),
        )
}

/// TEMPORARY MIGRATION: Blocks MCP requests with 503 while first-use migration from the
/// legacy single-account layout is pending; remove once first-use migration is retired.
async fn require_migrated(
    State(state): State<ServerState>,
    request: Request,
    next: Next,
) -> Response {
    if state.migration.is_pending().await {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(redoor_protocol::api::ErrorResponse {
                code: Some(redoor_protocol::api::ApiErrorCode::MigrationRequired),
                error: "Server upgrade requires migration confirmation in the web UI".to_string(),
            }),
        )
            .into_response();
    }
    next.run(request).await
}

/// Authenticates an access token on every request and never considers cookies or agent secrets.
async fn authenticate(State(state): State<McpState>, mut request: Request, next: Next) -> Response {
    let grant = match bearer_token(request.headers()) {
        Some(secret) => state.tokens.authenticate(secret).await,
        None => None,
    };
    let Some(grant) = grant else {
        return bearer_error(
            StatusCode::UNAUTHORIZED,
            "invalid_token",
            "A valid access token is required",
        );
    };
    let permit = match state.acquire(grant.id).await {
        Ok(permit) => permit,
        Err(status) => return bearer_error(status, "rate_limited", "MCP request limit exceeded"),
    };
    let principal = Principal::Token(grant);
    // Every log line written while serving the call names the token, like REST requests.
    let user = Some(std::sync::Arc::from(principal.log_label()));
    request.extensions_mut().insert(principal);
    request.extensions_mut().insert(permit);
    redoor_core::logging::user_scope(user, next.run(request)).await
}

/// Rejects browser origins unless explicitly configured, while native origin-less clients remain valid.
async fn validate_origin(State(state): State<McpState>, request: Request, next: Next) -> Response {
    let Some(origin) = request.headers().get(header::ORIGIN) else {
        return next.run(request).await;
    };
    let Ok(origin) = origin.to_str() else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if !state
        .allowed_origins
        .iter()
        .any(|allowed| allowed == origin)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}

/// Parses one bounded request, selects the wire protocol, dispatches, and audits the outcome.
async fn handler(
    State(state): State<ServerState>,
    Extension(principal): Extension<Principal>,
    Extension(_permit): Extension<ConcurrencyPermit>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let started = Instant::now();
    let token_id = principal.token_id().unwrap_or_default();
    let parsed: Result<serde_json::Value, _> = serde_json::from_slice(&body);
    let value = match parsed {
        Ok(value) => value,
        Err(_) => {
            return audit_error(
                token_id,
                None,
                None,
                started,
                error::McpError::parse("Invalid JSON"),
            );
        }
    };
    let protocol = transport::detect_protocol(&headers, &value);
    match protocol {
        WireProtocol::Stateless2026 => {
            handle_stateless_2026(&state, &principal, token_id, &headers, value, started).await
        }
        WireProtocol::Streamable2025 => {
            handle_streamable_2025(&state, &principal, token_id, &headers, value, started).await
        }
    }
}

/// Handles one strict `2026-07-28` request with required `params._meta` and mirrored headers.
async fn handle_stateless_2026(
    state: &ServerState,
    principal: &Principal,
    token_id: uuid::Uuid,
    headers: &HeaderMap,
    value: serde_json::Value,
    started: Instant,
) -> Response {
    let (request, version) = match JsonRpcRequest::validate(value) {
        Ok(request) => request,
        Err(error) => return audit_error(token_id, None, None, started, error),
    };
    let tool = request
        .params
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    if let Err(error) = transport::validate_headers(headers, &request, &version) {
        return audit_error(
            token_id,
            Some(&request.method),
            tool.as_deref(),
            started,
            error,
        );
    }
    match dispatch::request(state, principal, &request, WireProtocol::Stateless2026).await {
        Ok(result) => {
            audit(
                token_id,
                &request.method,
                tool.as_deref(),
                started,
                "success",
            );
            (
                StatusCode::OK,
                Json(JsonRpcResponse::complete(request.id, result)),
            )
                .into_response()
        }
        Err(error) => audit_error(
            token_id,
            Some(&request.method),
            tool.as_deref(),
            started,
            error,
        ),
    }
}

/// Handles one stateless Streamable HTTP (`2025-*`) JSON-RPC request or notification.
async fn handle_streamable_2025(
    state: &ServerState,
    principal: &Principal,
    token_id: uuid::Uuid,
    headers: &HeaderMap,
    value: serde_json::Value,
    started: Instant,
) -> Response {
    let message = match StreamableMessage::validate(value) {
        Ok(message) => message,
        Err(error) => return audit_error(token_id, None, None, started, error),
    };
    let (method, id) = match &message {
        StreamableMessage::Notification { method } => (method.as_str(), None),
        StreamableMessage::Request(request) => (request.method.as_str(), Some(request.id.clone())),
    };
    if let Err(error) = transport::validate_streamable_headers(headers, id) {
        return audit_error(token_id, Some(method), None, started, error);
    }
    let request = match message {
        StreamableMessage::Notification { method } => {
            audit(token_id, &method, None, started, "accepted");
            return StatusCode::ACCEPTED.into_response();
        }
        StreamableMessage::Request(request) => request,
    };
    let tool = request
        .params
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    match dispatch::request(state, principal, &request, WireProtocol::Streamable2025).await {
        Ok(result) => {
            audit(
                token_id,
                &request.method,
                tool.as_deref(),
                started,
                "success",
            );
            (
                StatusCode::OK,
                Json(JsonRpcResponse::complete(request.id, result)),
            )
                .into_response()
        }
        Err(error) => audit_error(
            token_id,
            Some(&request.method),
            tool.as_deref(),
            started,
            error.with_status(StatusCode::OK),
        ),
    }
}

/// Emits a standards-shaped bearer challenge without including credential material.
fn bearer_error(status: StatusCode, code: &str, message: &str) -> Response {
    let mut response = (
        status,
        Json(serde_json::json!({ "error": code, "error_description": message })),
    )
        .into_response();
    response.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        HeaderValue::from_str(&format!("Bearer realm=\"redoor-mcp\", error=\"{code}\""))
            .expect("static bearer challenge must be valid"),
    );
    response
}

/// Audits rejected protocol requests and converts them into their specified HTTP response.
fn audit_error(
    token_id: uuid::Uuid,
    method: Option<&str>,
    tool: Option<&str>,
    started: Instant,
    error: error::McpError,
) -> Response {
    audit(
        token_id,
        method.unwrap_or("invalid"),
        tool,
        started,
        &format!("error:{}", error.code),
    );
    error.into_response()
}

/// Records only the token id and request diagnostics, never headers, arguments, or secrets.
fn audit(token_id: uuid::Uuid, method: &str, tool: Option<&str>, started: Instant, outcome: &str) {
    log!(
        Level::Info,
        "MCP request: token_id={}, method={}, tool={}, duration_ms={}, outcome={}",
        token_id,
        method,
        tool.unwrap_or("-"),
        started.elapsed().as_millis(),
        outcome
    );
}
