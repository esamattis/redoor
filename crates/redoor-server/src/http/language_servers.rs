//! Language server routes: thin adapters over the agent's commands, and the websocket that
//! relays one editor window's LSP traffic.
//!
//! The server keeps no state about language servers, because the agent process owns them and
//! they outlive this server. All routes are session-only (see `access::routes`): starting one
//! runs project code, and an attached window sees file contents.

use super::{
    access::ResolvedDevice,
    agent_client::{
        DiscoverLanguageServer, LanguageServerLogs, ListLanguageServers, RestartLanguageServer,
        StartLanguageServer, StopLanguageServer,
    },
    attach_bridge::{
        AttachEvent, EventRole, MAX_ATTACH_MESSAGE_SIZE, forward_agent_to_browser,
        forward_browser_to_agent,
    },
    auth::ActiveSession,
    error::ApiError,
    session_watch::{SessionWatch, close_for_ended_session},
    state::ServerState,
    websocket_security::is_same_origin,
};
use crate::actors::router::{
    AttachLanguageServerRequest, LanguageServerStream, RouterHandle, RouterMsg, StreamCloseGuard,
};
use crate::workspaces::AgentKey;
use axum::{
    Extension, Json,
    extract::{
        Path, Query, State,
        ws::{WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use redoor_core::websocket::WebSocketTimeouts;
use redoor_protocol::{
    api::language_servers::{
        DiscoverLanguageServerRequest, DiscoverLanguageServerResponse, LanguageServerEvent,
        LanguageServerInfo, LanguageServerList, LanguageServerLogResponse,
        StartLanguageServerRequest,
    },
    ids::LanguageServerId,
};
use serde::Deserialize;
use tokio::sync::watch;
use uuid::Uuid;

/// The `{id}` of a language server route; `{agent}` comes from [`ResolvedDevice`].
#[derive(Deserialize)]
pub(crate) struct LanguageServerPath {
    id: String,
}

impl LanguageServerPath {
    /// Parses the id; a malformed one names no server, so it is a 404 like an unknown one.
    fn id(&self) -> Result<LanguageServerId, ApiError> {
        LanguageServerId::parse(&self.id).ok_or_else(not_found)
    }
}

/// The error for an id that names no server, such as one another window removed.
fn not_found() -> ApiError {
    ApiError::not_found("Language server no longer exists")
}

/// Where a log reader continues; without it the oldest retained line comes first.
#[derive(Deserialize)]
pub(crate) struct LogsQuery {
    after: Option<u64>,
}

/// Who attaches and whether it replaces another window that is attached.
#[derive(Deserialize)]
pub(crate) struct AttachQuery {
    /// Random id of the page load, so a reconnecting page is told from another window.
    window: Uuid,
    #[serde(default)]
    take_over: bool,
}

/// Route: `POST /api/v1/agents/{agent}/language-servers/discover`.
pub(crate) async fn discover_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    State(state): State<ServerState>,
    Json(request): Json<DiscoverLanguageServerRequest>,
) -> Result<Json<DiscoverLanguageServerResponse>, ApiError> {
    let request = DiscoverLanguageServer { request };
    Ok(Json(state.agents.call(&agent_id, request).await?))
}

/// Route: `GET /api/v1/agents/{agent}/language-servers`.
pub(crate) async fn list_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    State(state): State<ServerState>,
) -> Result<Json<LanguageServerList>, ApiError> {
    Ok(Json(
        state.agents.call(&agent_id, ListLanguageServers {}).await?,
    ))
}

/// Route: `POST /api/v1/agents/{agent}/language-servers`.
pub(crate) async fn start_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    State(state): State<ServerState>,
    Json(request): Json<StartLanguageServerRequest>,
) -> Result<Json<LanguageServerInfo>, ApiError> {
    let request = StartLanguageServer {
        request: Box::new(request),
    };
    Ok(Json(state.agents.call(&agent_id, request).await?))
}

/// Route: `POST /api/v1/agents/{agent}/language-servers/{id}/restart`.
pub(crate) async fn restart_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    Path(path): Path<LanguageServerPath>,
    State(state): State<ServerState>,
    Json(request): Json<StartLanguageServerRequest>,
) -> Result<Json<LanguageServerInfo>, ApiError> {
    let request = RestartLanguageServer {
        id: path.id()?,
        request: Box::new(request),
    };
    Ok(Json(state.agents.call(&agent_id, request).await?))
}

/// Route: `DELETE /api/v1/agents/{agent}/language-servers/{id}` stops a running server and
/// removes a stopped one.
pub(crate) async fn stop_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    Path(path): Path<LanguageServerPath>,
    State(state): State<ServerState>,
) -> Result<StatusCode, ApiError> {
    let request = StopLanguageServer { id: path.id()? };
    if state.agents.call(&agent_id, request).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(not_found())
    }
}

/// Route: `GET /api/v1/agents/{agent}/language-servers/{id}/logs?after=`.
pub(crate) async fn logs_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    Path(path): Path<LanguageServerPath>,
    Query(query): Query<LogsQuery>,
    State(state): State<ServerState>,
) -> Result<Json<LanguageServerLogResponse>, ApiError> {
    let request = LanguageServerLogs {
        id: path.id()?,
        after: query.after,
    };
    Ok(Json(state.agents.call(&agent_id, request).await?))
}

/// Route: `GET /api/v1/agents/{agent}/language-servers/{id}/ws?window=&take_over=` upgrades a
/// same-origin browser request and attaches it to a language server.
pub(crate) async fn attach_websocket_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    Path(path): Path<LanguageServerPath>,
    Query(query): Query<AttachQuery>,
    headers: HeaderMap,
    State(state): State<ServerState>,
    Extension(session): Extension<ActiveSession>,
    websocket: WebSocketUpgrade,
) -> Response {
    if !is_same_origin(&headers) {
        return (
            StatusCode::FORBIDDEN,
            "language server websocket origin is not allowed",
        )
            .into_response();
    }
    let server = match path.id() {
        Ok(id) => id,
        Err(error) => return error.into_response(),
    };
    let window = Window {
        router: state.router_ref.clone(),
        agent_id,
        server,
        window: query.window,
        take_over: query.take_over,
        timeouts: state.runtime.ws_timeouts,
        watch: SessionWatch::new(state.auth.clone(), &session),
    };
    websocket
        .max_message_size(MAX_ATTACH_MESSAGE_SIZE)
        .max_frame_size(MAX_ATTACH_MESSAGE_SIZE)
        .on_upgrade(move |socket| window.run(socket))
        .into_response()
}

/// One editor window's attachment once its socket is upgraded.
struct Window {
    router: RouterHandle,
    agent_id: AgentKey,
    server: LanguageServerId,
    window: Uuid,
    take_over: bool,
    timeouts: WebSocketTimeouts,
    /// Detaches the window once its browser session ends, like terminals.
    watch: SessionWatch,
}

impl Window {
    /// Relays LSP messages until the browser leaves, the agent lets the window go or the
    /// browser's sign-in session ends. The language server keeps running in the agent.
    async fn run(self, mut browser: WebSocket) {
        let attached = self
            .router
            .request(|reply| {
                RouterMsg::AttachLanguageServer(AttachLanguageServerRequest {
                    agent_id: self.agent_id.clone(),
                    server: self.server,
                    window: self.window,
                    take_over: self.take_over,
                    reply,
                })
            })
            .await;
        let Ok(Ok(attached)) = attached else {
            // The agent is away. Closing without an event makes the browser attach again,
            // which works once it is back.
            let _ = browser.close().await;
            return;
        };
        let LanguageServerStream {
            stream,
            output,
            input,
            mut events,
        } = attached;
        let released = events.released.take();
        let _close = StreamCloseGuard::new(self.router, self.agent_id, stream);
        let (ready, ready_rx) = watch::channel(false);
        let (mut sink, source) = browser.split();
        let session_ended = tokio::select! {
            // The browser has nothing to say in text frames.
            () = forward_browser_to_agent(source, &input, ready_rx, |_| false) => false,
            () = forward_agent_to_browser(
                output,
                events,
                async {
                    match released {
                        Some(released) => released.await.ok(),
                        None => std::future::pending().await,
                    }
                },
                &mut sink,
                self.timeouts,
                ready,
            ) => false,
            () = self.watch.ended() => true,
        };
        if session_ended {
            close_for_ended_session(&mut sink).await;
        }
    }
}

impl AttachEvent for LanguageServerEvent {
    /// Every other event has its own path through the bridge: the final ones release the
    /// window and activity is a latest value.
    fn role(&self) -> EventRole {
        match self {
            Self::Ready => EventRole::Ready,
            Self::Activity { .. } | Self::InUse | Self::TakenOver | Self::Stopped { .. } => {
                EventRole::Ignored
            }
        }
    }
}
