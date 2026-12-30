//! Browser terminal endpoint: attaches one browser websocket to one terminal session, through
//! an attach stream to the agent that runs the shell. Closing the socket only detaches; the
//! shell keeps running in the agent.

use super::{
    access::Principal,
    attach_bridge::{
        AttachEvent, EventRole, MAX_ATTACH_MESSAGE_SIZE, forward_agent_to_browser,
        forward_browser_to_agent, send_event,
    },
    auth::ActiveSession,
    session_watch::{SessionWatch, close_for_ended_session},
    state::ServerState,
    terminal_sessions::parse_session_id,
    websocket_security::is_same_origin,
};
use crate::actors::lanes::ControlLanes;
use crate::actors::router::{
    AttachTerminalRequest, RouterHandle, RouterMsg, StreamCloseGuard, TerminalStream,
};
use crate::terminals::registry::{DetachReason, TerminalRegistry, ViewerTicket};
use axum::{
    Extension,
    extract::{
        Path, Query, State as AxumState,
        ws::{WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use redoor_core::websocket::WebSocketTimeouts;
use redoor_protocol::{
    ids::{RequestId, TerminalSessionId},
    wire::{
        ServerToAgent,
        terminal::{TerminalClientMessage, TerminalServerMessage, TerminalSize},
    },
};
use serde::Deserialize;
use tokio::sync::watch;

/// The viewer's terminal size, validated before the upgrade is accepted.
#[derive(Deserialize)]
pub(crate) struct AttachQuery {
    rows: u16,
    cols: u16,
}

/// Upgrades a same-origin browser request and attaches it to a listed session.
pub(crate) async fn attach_terminal_websocket_handler(
    Path(id): Path<String>,
    Query(query): Query<AttachQuery>,
    headers: HeaderMap,
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    Extension(session): Extension<ActiveSession>,
    websocket: WebSocketUpgrade,
) -> Response {
    let size = match TerminalSize::new(query.rows, query.cols) {
        Ok(size) => size,
        Err(error) => return (StatusCode::BAD_REQUEST, error.to_string()).into_response(),
    };
    if !is_same_origin(&headers) {
        return (
            StatusCode::FORBIDDEN,
            "terminal websocket origin is not allowed",
        )
            .into_response();
    }
    let owner = principal.owner().to_string();
    let id = match parse_session_id(&id) {
        Ok(id) if state.terminals.contains(&owner, id) => id,
        Ok(_) => return super::terminal_sessions::session_not_found().into_response(),
        Err(error) => return error.into_response(),
    };
    let viewer = Viewer {
        registry: state.terminals.clone(),
        router: state.router_ref.clone(),
        owner,
        id,
        size,
        timeouts: state.runtime.ws_timeouts,
        watch: SessionWatch::new(state.auth.clone(), &session),
    };
    websocket
        .max_message_size(MAX_ATTACH_MESSAGE_SIZE)
        .max_frame_size(MAX_ATTACH_MESSAGE_SIZE)
        .on_upgrade(move |socket| viewer.run(socket))
        .into_response()
}

/// Everything one attach needs once the socket is upgraded, gathered so the bridge does not
/// take a long list of loose arguments.
struct Viewer {
    registry: TerminalRegistry,
    router: RouterHandle,
    owner: String,
    id: TerminalSessionId,
    size: TerminalSize,
    timeouts: WebSocketTimeouts,
    /// Detaches the viewer once the browser session ends, so a terminal left open in an
    /// idle browser stops showing the shell; the shell itself keeps running.
    watch: SessionWatch,
}

/// Tells the registry the viewer left, however the bridge ends.
struct DetachGuard {
    registry: TerminalRegistry,
    id: TerminalSessionId,
    serial: u64,
}

impl Drop for DetachGuard {
    fn drop(&mut self) {
        self.registry.detach(self.id, self.serial);
    }
}

impl Viewer {
    /// Becomes the session's viewer and relays between the browser and an attach stream on
    /// the agent until the browser leaves, the session lets the viewer go, the stream ends
    /// or the browser's sign-in session ends.
    async fn run(self, mut browser: WebSocket) {
        let Self {
            registry,
            router,
            owner,
            id,
            size,
            timeouts,
            watch: session_watch,
        } = self;
        let Some(ViewerTicket {
            serial,
            agent: agent_id,
            reason,
            ended,
        }) = registry.attach(&owner, id)
        else {
            // Closed between the lookup and the attach.
            let _ = send_event(&mut browser, &TerminalServerMessage::Closed).await;
            let _ = browser.close().await;
            return;
        };
        let _detach = DetachGuard {
            registry,
            id,
            serial,
        };
        if let Some(event) = ended {
            let _ = send_event(&mut browser, &event).await;
            let _ = browser.close().await;
            return;
        }
        let attached = router
            .request(|reply| {
                RouterMsg::AttachTerminal(AttachTerminalRequest {
                    agent_id: agent_id.clone(),
                    session: id,
                    size,
                    reply,
                })
            })
            .await;
        let Ok(Ok(terminal)) = attached else {
            // The agent is away, such as while it reconnects after a server restart. Closing
            // without an event makes the browser attach again, which works once it is back.
            let _ = browser.close().await;
            return;
        };
        let _close = StreamCloseGuard::new(router, agent_id, terminal.stream);
        let TerminalStream {
            stream,
            output,
            input,
            events,
        } = terminal;
        let resizes = input.lease().link.lanes().clone();
        // The registry dropping the reason means the session was closed.
        let released = async {
            Some(
                reason
                    .await
                    .map_or(TerminalServerMessage::Closed, DetachReason::message),
            )
        };
        let (ready, ready_rx) = watch::channel(false);
        let (mut sink, source) = browser.split();
        let session_ended = tokio::select! {
            () = forward_browser_to_agent(source, &input, ready_rx, |text| {
                apply_resize(text, &resizes, stream)
            }) => false,
            () = forward_agent_to_browser(output, events, released, &mut sink, timeouts, ready) => false,
            () = session_watch.ended() => true,
        };
        if session_ended {
            close_for_ended_session(&mut sink).await;
        }
    }
}

/// Applies a text frame from the browser, which can only be a resize; anything else ends the
/// attachment.
///
/// Resizes go ahead of queued keystrokes, so a paste does not delay them.
fn apply_resize(text: &str, resizes: &ControlLanes, stream: RequestId) -> bool {
    let Ok(TerminalClientMessage::Resize { size }) = serde_json::from_str(text) else {
        return false;
    };
    if size.validate().is_err() {
        return false;
    }
    resizes.try_priority_or_command(ServerToAgent::TerminalResize { stream, size });
    true
}

impl AttachEvent for TerminalServerMessage {
    /// Server-only messages from an agent mean nothing.
    fn role(&self) -> EventRole {
        match self {
            Self::Ready => EventRole::Ready,
            Self::Exit { .. } | Self::Error { .. } => EventRole::Final,
            Self::TakenOver | Self::Closed => EventRole::Ignored,
        }
    }
}
