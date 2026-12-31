//! Per-agent websocket session actor: requires the `hello`, then bridges the multiplexed
//! connection to the router and the stream tables through bounded, prioritized lanes.

use crate::actors::activity::ConnectionActivity;
use crate::actors::lanes::{ControlLaneReceivers, ControlLanes, QueuedCommand};
use crate::actors::router::{
    ConnectionStreams, RegisterAgentRequest, RegistrationRejection, RouteResponse,
    RouteTransferReadyRequest, RouterHandle, RouterMsg, TransferProgressUpdateRequest,
    invalid_identity,
};
use crate::agent_approvals::{Admission, AgentApprovals, ApprovalGuard, Candidate};
use crate::http::client_address::ClientAddress;
use crate::terminals::registry::TerminalRegistry;
use crate::watchdog::{ConnectVerdict, ConnectingDaemon, WatchdogHandle, WatchdogRegistry};
use crate::workspaces::AgentKey;
use axum::extract::ws::{Message as WsMessage, WebSocket};
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use redoor_core::log;
use redoor_core::websocket::WebSocketTimeouts;
use redoor_protocol::wire::agent_auth::{HandshakeNonces, TokenProof};
use redoor_protocol::wire::handshake::RejectReason;
use redoor_protocol::wire::identity_key::IdentityPublicKey;
use redoor_protocol::wire::log::Level;
use redoor_protocol::wire::registration::{AgentCapabilities, AgentIdentity};
use redoor_protocol::{
    ids::{AgentId, SocketId},
    wire::{
        AgentToServer, ServerToAgent, command::CommandErrorKind, request::CommandOutcome,
        stream::StreamChunk,
    },
};
use tokio::sync::oneshot;
use tokio::time::{Duration, Instant};

/// Per-agent command backlog allowed before REST admission fails fast.
pub(crate) const CONTROL_COMMAND_QUEUE_CAPACITY: usize = 64;
/// Lifecycle and cancellation traffic has independent capacity from ordinary commands.
const CONTROL_PRIORITY_QUEUE_CAPACITY: usize = 16;
/// How much of an unparsable agent frame is logged; results can be large and carry file
/// contents, and the start of the frame is enough to diagnose it.
const MALFORMED_FRAME_LOG_CHARS: usize = 512;
/// How long an upgraded socket may stay silent before its `hello`.
///
/// The upgrade already required a proof of the token, so this only bounds how long a stuck or
/// buggy client, or one replaying a captured upgrade request, can hold a socket that does not
/// speak for any agent.
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a refused connection may take to flush its `rejected` frame before it is dropped.
const REJECTION_FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

/// Converts a lane receive result into the next outbound frame while tracking when that lane
/// has closed.
fn take_outbound_frame<T>(frame: Option<T>, lane_closed: &mut bool) -> Option<T> {
    if frame.is_none() {
        *lane_closed = true;
    }
    frame
}

/// Converts a command lane receive result into the next outbound frame, skipping commands a
/// cancel withdrew before they were written, while tracking when the lane has closed.
fn take_command(command: Option<QueuedCommand>, lane_closed: &mut bool) -> Option<WsMessage> {
    let command = take_outbound_frame(command, lane_closed)?;
    if command
        .ticket
        .as_ref()
        .is_some_and(|ticket| !ticket.mark_written())
    {
        return None;
    }
    encode_frame(&command.frame)
}

/// Converts a data lane receive result into the next outbound frame while tracking when that
/// lane has closed.
fn take_data_frame(frame: Option<StreamChunk>, lane_closed: &mut bool) -> Option<WsMessage> {
    if frame.is_none() {
        *lane_closed = true;
    }
    frame.map(|chunk| WsMessage::Binary(chunk.to_bytes().into()))
}

/// Encodes one typed control frame for the socket; this writer is the only place the
/// server-to-agent control protocol becomes JSON.
fn encode_frame(frame: &ServerToAgent) -> Option<WsMessage> {
    match serde_json::to_string(frame) {
        Ok(json) => Some(WsMessage::Text(json.into())),
        Err(error) => {
            redoor_core::log_failure!(
                Level::Error,
                "Failed to serialize control frame for agent: error={}",
                error
            );
            None
        }
    }
}

/// Whether `frame` ends the connection, so nothing may follow it. The server closes the
/// socket itself instead of trusting the agent to do so, because the agent may be one whose
/// approval was just removed.
fn ends_connection(frame: &ServerToAgent) -> bool {
    matches!(
        frame,
        ServerToAgent::Rejected { .. } | ServerToAgent::Evicted { .. }
    )
}

/// The identity fields of an agent's `hello`, unpacked from the wire frame.
struct Hello {
    agent_id: AgentId,
    agent_name: String,
    /// The identity key the agent proved to hold.
    public_key: IdentityPublicKey,
    identity: AgentIdentity,
    capabilities: AgentCapabilities,
    /// Spec hash of a managed daemon, checked against the watchdog's latest ensure report.
    spec_hash: Option<String>,
}

/// Whether the read loop keeps serving the socket after one frame.
#[derive(Debug, PartialEq, Eq)]
enum SessionStep {
    Continue,
    /// The peer broke the protocol; drop the socket right away.
    Close,
    /// The `hello` was refused; flush the queued `rejected` frame, then close.
    Rejected,
}

/// Runtime state held for one websocket-backed agent session.
struct SessionRuntime {
    /// Canonical username of the workspace whose token authenticated this connection.
    owner: String,
    /// Identifies the websocket connection so the router can map routed work back
    /// to this specific session.
    socket_id: SocketId,
    /// Provides the actor handle used to register the session and forward control
    /// and streaming messages into the routing layer.
    router_ref: RouterHandle,
    /// Absent until the router accepted this connection's `hello`; afterwards every frame is
    /// attributed to this owned agent, because frames themselves carry no identity.
    agent_id: Option<AgentKey>,
    /// Typed command and priority lanes this session's writer drains.
    lanes: ControlLanes,
    /// The proof of the token over both handshake nonces the `hello` must carry. The upgrade
    /// proof is replayable, so this is what shows the agent took part in this handshake.
    hello_proof: TokenProof,
    /// What the agent's signature must cover.
    handshake: ServerHandshake,
    /// Where the connection came from, for the user who decides about a new agent.
    remote: ClientAddress,
    /// The users' decisions about agents the server did not start.
    approvals: AgentApprovals,

    /// Populated after `hello` if the agent id has a matching watchdog supervisor. The stale
    /// check uses this to signal the supervisor when the WebSocket goes silent. Stays `None`
    /// for agents that aren't supervised (e.g. manually-spawned external agents), whose stale
    /// sockets are closed without restarting a process.
    watchdog: Option<WatchdogHandle>,
    /// Terminal sessions the agent reports; sessions belong to the agent process, so its
    /// reports replace what the server knew about them.
    terminals: TerminalRegistry,
    /// Payload stream tables of the registered session; credit the agent returns for
    /// server-to-agent streams is applied here directly, never through the router mailbox.
    streams: Option<ConnectionStreams>,
    /// When the agent last sent anything; drives the stale check here and tells the router
    /// whether this connection is still healthy when another `hello` claims its id.
    activity: ConnectionActivity,
}

impl SessionRuntime {
    /// Handles one control frame: `hello` before registration, everything else after it.
    async fn handle_control_message(
        &mut self,
        message: AgentToServer,
        watchdog_registry: &WatchdogRegistry,
    ) -> SessionStep {
        match (self.agent_id.clone(), message) {
            (
                None,
                AgentToServer::Hello {
                    agent_id,
                    agent_name,
                    token_proof,
                    agent_key,
                    agent_signature,
                    identity,
                    capabilities,
                    spec_hash,
                },
            ) => {
                if !self.hello_proof.matches(&token_proof) {
                    log!(
                        Level::Warning,
                        "Closing agent socket whose hello does not prove the token: socket_id={}",
                        self.socket_id
                    );
                    return SessionStep::Close;
                }
                if !agent_key.signed_as_agent(
                    &self.handshake.nonces,
                    &self.handshake.server_key,
                    &agent_id,
                    &agent_signature,
                ) {
                    log!(
                        Level::Warning,
                        "Closing agent socket whose hello is not signed with its key: socket_id={}",
                        self.socket_id
                    );
                    return SessionStep::Close;
                }
                self.register(
                    Hello {
                        agent_id,
                        agent_name,
                        public_key: agent_key,
                        identity: *identity,
                        capabilities,
                        spec_hash,
                    },
                    watchdog_registry,
                )
                .await
            }
            (None, other) => {
                log!(
                    Level::Warning,
                    "Closing agent socket that sent a frame before hello: socket_id={}, frame={}",
                    self.socket_id,
                    other.kind()
                );
                SessionStep::Close
            }
            (Some(_), AgentToServer::Hello { .. }) => {
                log!(
                    Level::Warning,
                    "Closing agent socket that sent a second hello: socket_id={}",
                    self.socket_id
                );
                SessionStep::Close
            }
            (Some(agent_id), other) => {
                self.handle_agent_frame(agent_id, other).await;
                SessionStep::Continue
            }
        }
    }

    /// Queues the answer to a refused `hello`.
    fn reject(&self, hello: &Hello, reason: RejectReason, message: &str) -> SessionStep {
        // A waiting agent repeats this every few seconds; the approvals log it once.
        let level = match reason {
            RejectReason::PendingApproval | RejectReason::Denied => Level::Debug,
            _ => Level::Warning,
        };
        log!(
            level,
            "Rejecting agent: owner={}, agent_id={}, agent_name={}, fingerprint={}, reason={:?}",
            self.owner,
            hello.agent_id,
            hello.agent_name,
            hello.public_key.fingerprint(),
            reason
        );
        let _ = self.lanes.try_priority(ServerToAgent::Rejected {
            reason,
            message: message.to_string(),
        });
        SessionStep::Rejected
    }

    /// Checks the key of a server-managed device's daemon with its supervisor, returning the
    /// attempt it belongs to, or the answer to a refused one.
    async fn admit_managed(
        &self,
        watchdog: &WatchdogHandle,
        hello: &Hello,
    ) -> Result<u64, SessionStep> {
        let verdict = match &hello.spec_hash {
            Some(spec_hash) => {
                let daemon = ConnectingDaemon {
                    binary: hello.identity.binary.clone(),
                    spec_hash: spec_hash.clone(),
                    public_key: hello.public_key,
                };
                watchdog
                    .mark_connected(self.socket_id.clone(), daemon)
                    .await
            }
            // Only the daemons the server starts have launch settings, so this is an agent
            // someone started by hand with the id of a managed device.
            None => ConnectVerdict::UnknownKey,
        };
        let (reason, message) = match verdict {
            ConnectVerdict::Accepted(attempt_generation) => return Ok(attempt_generation),
            ConnectVerdict::Stopped => (
                RejectReason::Stopped,
                "Managed agent is intentionally stopped",
            ),
            ConnectVerdict::Superseded => (
                RejectReason::Superseded,
                "This daemon's build or settings differ from the daemon the server started; it is being replaced",
            ),
            ConnectVerdict::UnknownKey => (
                RejectReason::UnknownKey,
                "This id belongs to a device the server manages, but the key is not the one that device's agent reported; if it is that device, start it in the web UI",
            ),
        };
        Err(self.reject(hello, reason, message))
    }

    /// Checks that a user approved an agent the server did not start. The guard must be held
    /// until the router has answered, so the approval cannot disappear in between.
    async fn admit_approved(
        &self,
        agent: &AgentKey,
        hello: &Hello,
    ) -> Result<ApprovalGuard, SessionStep> {
        // Checked before a user is asked, because an approval could not help such an agent.
        if let Some(message) = invalid_identity(&hello.agent_id, &hello.agent_name) {
            return Err(self.reject(hello, RejectReason::InvalidIdentity, &message));
        }
        let candidate = Candidate {
            agent,
            public_key: &hello.public_key,
            agent_name: &hello.agent_name,
            identity: &hello.identity,
            remote: &self.remote,
        };
        match self.approvals.admit(candidate).await {
            Ok(Admission::Approved(guard)) => Ok(guard),
            Ok(Admission::Refused { reason, message }) => Err(self.reject(hello, reason, message)),
            Err(error) => {
                redoor_core::log_failure!(
                    Level::Error,
                    "Closing agent socket because its approval cannot be checked: agent={}, error={:#}",
                    agent,
                    error
                );
                Err(SessionStep::Close)
            }
        }
    }

    /// Links the watchdog supervisor or checks the user's approval, and asks the router to
    /// accept the agent.
    async fn register(
        &mut self,
        hello: Hello,
        watchdog_registry: &WatchdogRegistry,
    ) -> SessionStep {
        let agent_key = AgentKey::new(&self.owner, hello.agent_id.clone());
        // Look up the supervisor for this `(owner, agent_id)`, so a managed daemon can only
        // attach to a supervisor owned by the same user whose token authenticated the socket.
        self.watchdog = watchdog_registry.lookup(&agent_key.watchdog_key());
        if self.watchdog.is_none() && hello.spec_hash.is_some() {
            // A managed daemon whose device this server does not manage for this user must not
            // show up as a standalone device; the rejection ends it.
            return self.reject(
                &hello,
                RejectReason::Stopped,
                "This server manages no device with this agent's id",
            );
        }
        let mut watchdog_attempt_generation = None;
        let mut approval = None;
        // Taken so that a refused session has no supervisor to report its end to.
        if let Some(watchdog) = self.watchdog.take() {
            match self.admit_managed(&watchdog, &hello).await {
                Ok(attempt_generation) => watchdog_attempt_generation = Some(attempt_generation),
                Err(step) => return step,
            }
            log!(
                Level::Debug,
                "Session linked to watchdog supervisor: owner={}, agent_name={}",
                self.owner,
                hello.agent_name
            );
            self.watchdog = Some(watchdog);
        } else {
            match self.admit_approved(&agent_key, &hello).await {
                Ok(guard) => approval = Some(guard),
                Err(step) => return step,
            }
        }
        let streams = ConnectionStreams::new(agent_key.clone());
        let (owner, socket_id, lanes, watchdog) = (
            self.owner.clone(),
            self.socket_id.clone(),
            self.lanes.clone(),
            self.watchdog.clone(),
        );
        let registered_streams = streams.clone();
        let activity = self.activity.clone();
        // Registration installs the routing entry every later frame depends on, so a
        // momentarily full mailbox must delay it rather than silently drop it.
        let decision = self
            .router_ref
            .request(move |reply| {
                RouterMsg::RegisterAgent(Box::new(RegisterAgentRequest {
                    owner,
                    agent_id: hello.agent_id,
                    agent_name: hello.agent_name,
                    public_key: hello.public_key,
                    socket_id,
                    lanes,
                    identity: hello.identity,
                    capabilities: hello.capabilities,
                    watchdog,
                    watchdog_attempt_generation,
                    streams: registered_streams,
                    activity,
                    reply: Some(reply),
                }))
            })
            .await;
        drop(approval);
        match decision {
            Ok(Ok(())) => {
                self.streams = Some(streams);
                self.agent_id = Some(agent_key);
                SessionStep::Continue
            }
            Ok(Err(RegistrationRejection { reason, message })) => {
                log!(
                    Level::Warning,
                    "Agent hello rejected: agent={}, socket_id={}, reason={:?}, message={}",
                    agent_key,
                    self.socket_id,
                    reason,
                    message
                );
                if let Some(watchdog) = self.watchdog.take() {
                    watchdog.mark_disconnected(self.socket_id.clone());
                }
                SessionStep::Rejected
            }
            Err(error) => {
                redoor_core::log_failure!(
                    Level::Error,
                    "Failed to register agent: agent={}, socket_id={}, error={}",
                    agent_key,
                    self.socket_id,
                    error
                );
                SessionStep::Close
            }
        }
    }

    /// Handles a frame from a session whose `hello` was accepted.
    ///
    /// Frames carry no agent id: the session's registered key (bound to an authenticated
    /// upgrade) is the only identity the router checks ownership against, so a client cannot
    /// answer or steer another agent's requests.
    async fn handle_agent_frame(&mut self, agent_id: AgentKey, message: AgentToServer) {
        match message {
            AgentToServer::Hello { .. } => {}
            AgentToServer::Result { id, outcome } => {
                // Terminal responses release pending requests and transfer state, so
                // temporary mailbox pressure must never discard their cleanup signal.
                if let Err(error) = self
                    .router_ref
                    .send_async(RouterMsg::RouteResponse(RouteResponse {
                        agent_id: agent_id.clone(),
                        socket_id: self.socket_id.clone(),
                        request_id: id,
                        result: outcome,
                    }))
                    .await
                {
                    redoor_core::log_failure!(
                        Level::Error,
                        "Failed to queue command response: agent_id={}, request_id={}, error={}",
                        agent_id,
                        id,
                        error
                    );
                }
            }
            AgentToServer::PublishRequest { id } => {
                let _ = self
                    .router_ref
                    .send_async(RouterMsg::BeginUploadPublication {
                        agent_id,
                        socket_id: self.socket_id.clone(),
                        request_id: id,
                    })
                    .await;
            }
            AgentToServer::Credit { stream, frames } => {
                let first = self
                    .streams
                    .as_ref()
                    .is_some_and(|streams| streams.grant_outbound(stream, frames));
                // An upload's first grant is the agent's signal that its worker is ready.
                if first {
                    let _ = self
                        .router_ref
                        .send_async(RouterMsg::RouteTransferReady(RouteTransferReadyRequest {
                            agent_id,
                            socket_id: self.socket_id.clone(),
                            request_id: stream,
                        }))
                        .await;
                }
            }
            AgentToServer::TerminalEvent { stream, event } => {
                if let Some(streams) = &self.streams {
                    streams.deliver_terminal_event(stream, event);
                }
            }
            AgentToServer::LanguageServerEvent { stream, event } => {
                if let Some(streams) = &self.streams {
                    streams.deliver_language_server_event(stream, event);
                }
            }
            AgentToServer::TerminalSessions { sessions } => {
                self.terminals.report(&agent_id, sessions);
            }
            AgentToServer::OpenPath { path, kind } => {
                // Rare and typed by a person, so waiting for mailbox capacity is cheap while
                // dropping it would silently ignore the command.
                let _ = self
                    .router_ref
                    .send_async(RouterMsg::OpenPath {
                        agent_id,
                        socket_id: self.socket_id.clone(),
                        path,
                        kind,
                    })
                    .await;
            }
            AgentToServer::TransferVerification {
                id,
                bytes,
                verifying,
            } => {
                self.router_ref
                    .send_async(RouterMsg::LocalVerification {
                        agent_id,
                        request_id: id,
                        bytes,
                        verifying,
                    })
                    .await
                    .ok();
            }
            AgentToServer::TransferProgress {
                id,
                transferred_bytes,
                total_bytes,
            } => {
                // Late archive totals and local copy progress arrive once or rarely, so waiting
                // for mailbox capacity is cheap while dropping them would leave stale progress.
                let _ = self
                    .router_ref
                    .send_async(RouterMsg::TransferProgressUpdate(
                        TransferProgressUpdateRequest {
                            agent_id,
                            socket_id: self.socket_id.clone(),
                            request_id: id,
                            transferred_bytes,
                            total_bytes,
                        },
                    ))
                    .await;
            }
        }
    }

    /// Unregisters the session's agent after the websocket goes away.
    async fn shutdown(self) {
        if let Some(watchdog) = self.watchdog.as_ref() {
            watchdog.mark_disconnected(self.socket_id.clone());
        }
        let registered = self.agent_id.is_some();
        if let Some(agent_id) = self.agent_id
            && let Err(error) = self
                .router_ref
                .send_async(RouterMsg::UnregisterAgent {
                    agent_id: agent_id.clone(),
                    socket_id: self.socket_id.clone(),
                })
                .await
        {
            redoor_core::log_failure!(
                Level::Error,
                "Failed to queue disconnected agent cleanup: agent_id={}, socket_id={}, error={}",
                agent_id,
                self.socket_id,
                error
            );
        }

        // An agent waiting for approval opens a socket every few seconds.
        let level = if registered {
            Level::Info
        } else {
            Level::Debug
        };
        log!(level, "Session stopped: socket_id={}", self.socket_id);
    }

    /// Dispatches one inbound websocket frame to the appropriate handler.
    async fn handle_ws_message(
        &mut self,
        message: WsMessage,
        watchdog_registry: &WatchdogRegistry,
    ) -> SessionStep {
        match message {
            WsMessage::Text(text) => match serde_json::from_str::<AgentToServer>(&text) {
                Ok(message) => {
                    self.handle_control_message(message, watchdog_registry)
                        .await
                }
                Err(error) if self.agent_id.is_none() => {
                    log!(
                        Level::Warning,
                        "Closing agent socket whose first frame is not a hello: socket_id={}, error={}",
                        self.socket_id,
                        error
                    );
                    SessionStep::Close
                }
                Err(error) => self.handle_malformed_frame(&text, error).await,
            },
            WsMessage::Binary(bytes) => self.handle_stream_frame(bytes).await,
            _ => SessionStep::Continue,
        }
    }

    /// Decides on a periodic check whether the socket must close: a socket that never said
    /// `hello`, or one that has been silent past the stale timeout (a half-open connection,
    /// e.g. a dead SSH tunnel). Managed agents also ask their watchdog for a restart.
    fn should_close(&self, opened_at: Instant, timeouts: &WebSocketTimeouts) -> bool {
        if self.agent_id.is_none() && opened_at.elapsed() > HELLO_TIMEOUT {
            log!(
                Level::Warning,
                "Closing agent socket that sent no hello: socket_id={}",
                self.socket_id
            );
            return true;
        }
        let idle = self.activity.idle();
        if idle <= timeouts.stale_timeout {
            return false;
        }
        if let Some(watchdog) = self.watchdog.as_ref() {
            log!(
                Level::Warning,
                "WebSocket stale for {:?}, requesting restart: agent_name={}, socket_id={}",
                idle,
                watchdog.key(),
                self.socket_id
            );
            watchdog.signal_stale(self.socket_id.clone());
        } else {
            log!(
                Level::Warning,
                "Unmanaged WebSocket stale for {:?}, closing session: socket_id={}",
                idle,
                self.socket_id
            );
        }
        true
    }

    /// Logs a frame that did not parse and fails the request it belongs to, if it is a result.
    ///
    /// The flow would otherwise wait forever for a result that already came. Only a prefix of
    /// the frame is logged, because results can be large and carry file contents.
    async fn handle_malformed_frame(
        &mut self,
        text: &str,
        error: serde_json::Error,
    ) -> SessionStep {
        let prefix: String = text.chars().take(MALFORMED_FRAME_LOG_CHARS).collect();
        redoor_core::log_failure!(
            Level::Error,
            "Failed to deserialize agent frame: {1}, text prefix: {0}",
            prefix,
            error
        );
        let (Some(agent_id), Some(request_id)) = (
            self.agent_id.clone(),
            AgentToServer::unparsed_result_request_id(text),
        ) else {
            return SessionStep::Continue;
        };
        let response = RouteResponse {
            agent_id,
            socket_id: self.socket_id.clone(),
            request_id,
            result: CommandOutcome::error(
                CommandErrorKind::Internal,
                format!("Agent sent a malformed result: {error}"),
            ),
        };
        if self
            .router_ref
            .send_async(RouterMsg::RouteResponse(response))
            .await
            .is_err()
        {
            return SessionStep::Close;
        }
        SessionStep::Continue
    }

    /// Hands one binary frame straight to its stream's consumer.
    ///
    /// Payload never passes through the router: only a stream's terminal frame is reported to
    /// it. Every stream is credited, so delivery never waits on a consumer and a stalled HTTP
    /// client or copy destination cannot freeze the other streams of this connection.
    async fn handle_stream_frame(&mut self, bytes: bytes::Bytes) -> SessionStep {
        let Some(streams) = &self.streams else {
            log!(
                Level::Warning,
                "Closing agent socket that sent stream data before hello: socket_id={}",
                self.socket_id
            );
            return SessionStep::Close;
        };
        let chunk = match StreamChunk::from_bytes(bytes) {
            Ok(chunk) => chunk,
            Err(error) => {
                log!(
                    Level::Warning,
                    "Closing agent socket that sent a malformed stream frame: socket_id={}, error={}",
                    self.socket_id,
                    error
                );
                return SessionStep::Close;
            }
        };
        if let Some(violation) = streams.deliver(chunk)
            && self
                .router_ref
                .send_async(RouterMsg::CreditViolated(violation))
                .await
                .is_err()
        {
            return SessionStep::Close;
        }
        SessionStep::Continue
    }
}

/// Sends one keepalive ping; a ping forces a write, so a dead connection fails here and the
/// session can tear down instead of lingering. Returns whether the ping was written.
async fn send_ping(sender: &mut SplitSink<WebSocket, WsMessage>, timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, sender.send(WsMessage::Ping(bytes::Bytes::new()))).await,
        Ok(Ok(()))
    )
}

/// The server's half of a handshake, which the agent's signature must cover.
pub(crate) struct ServerHandshake {
    pub(crate) nonces: HandshakeNonces,
    /// The key the server presented on this connection.
    pub(crate) server_key: IdentityPublicKey,
}

/// Context handed from the authenticated HTTP upgrade to [`handle_websocket`].
pub(crate) struct AgentWebSocketContext {
    /// Canonical username of the workspace whose token proved the upgrade.
    pub(crate) owner: String,
    /// Unique identifier for this socket connection.
    pub(crate) socket_id: SocketId,
    /// Handle to the router actor.
    pub(crate) router_ref: RouterHandle,
    /// Watchdog registry used to associate managed agent connections.
    pub(crate) watchdog_registry: WatchdogRegistry,
    /// Process-wide terminal session registry.
    pub(crate) terminals: TerminalRegistry,
    /// Keepalive and write timeouts for the websocket.
    pub(crate) timeouts: redoor_core::websocket::WebSocketTimeouts,
    /// Expected `hello` proof derived from the upgrade nonces.
    pub(crate) hello_proof: TokenProof,
    /// What the agent's signature must cover.
    pub(crate) handshake: ServerHandshake,
    /// Peer and forwarded address of the connection.
    pub(crate) remote: ClientAddress,
    /// The users' decisions about agents the server did not start.
    pub(crate) approvals: AgentApprovals,
}

/// Entry point for a new agent connection whose upgrade proved the token. Splits the socket
/// into send/receive halves and wires them to the router using explicit Tokio channels; the
/// `hello` must carry `hello_proof` and the agent's signature before the agent is registered.
pub(crate) async fn handle_websocket(socket: WebSocket, context: AgentWebSocketContext) {
    let AgentWebSocketContext {
        owner,
        socket_id,
        router_ref,
        watchdog_registry,
        terminals,
        timeouts,
        hello_proof,
        handshake,
        remote,
        approvals,
    } = context;
    let (mut sender, mut receiver) = socket.split::<WsMessage>();
    let (lanes, receivers) = ControlLanes::bounded(
        CONTROL_COMMAND_QUEUE_CAPACITY,
        CONTROL_PRIORITY_QUEUE_CAPACITY,
    );
    let ControlLaneReceivers {
        commands: mut rx_out_commands,
        priority: mut rx_out_priority,
        interactive: mut rx_out_interactive,
        bulk: mut rx_out_bulk,
    } = receivers;

    let mut runtime = SessionRuntime {
        owner,
        socket_id: socket_id.clone(),
        router_ref,
        agent_id: None,
        lanes,
        hello_proof,
        handshake,
        remote,
        approvals,
        watchdog: None,
        terminals,
        streams: None,
        activity: ConnectionActivity::new(ConnectionActivity::healthy_window(&timeouts)),
    };

    log!(Level::Info, "Session started: socket_id={}", socket_id);

    // The writer task signals through this channel when it ends, so the reader
    // loop can stop promptly instead of waiting for the read side to notice the
    // broken connection.
    let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<()>();

    let mut writer_task = tokio::spawn(async move {
        let mut commands_closed = false;
        let mut priority_closed = false;
        let mut interactive_closed = false;
        let mut bulk_closed = false;
        let mut ping_interval = timeouts.keepalive_interval();

        loop {
            // `biased` drains the classes in strict order: priority control, commands,
            // interactive terminal input, then bulk data. A data frame is at most 64 KiB, so a
            // control frame never waits behind more than one of them.
            let mut last = false;
            let next_message = tokio::select! {
                biased;
                _ = ping_interval.tick() => {
                    if !send_ping(&mut sender, timeouts.stale_timeout).await {
                        break;
                    }
                    continue;
                }
                frame = rx_out_priority.recv(), if !priority_closed => {
                    let frame = take_outbound_frame(frame, &mut priority_closed);
                    last = frame.as_ref().is_some_and(ends_connection);
                    frame.as_ref().and_then(encode_frame)
                }
                frame = rx_out_commands.recv(), if !commands_closed => take_command(frame, &mut commands_closed),
                frame = rx_out_interactive.recv(), if !interactive_closed => take_data_frame(frame, &mut interactive_closed),
                frame = rx_out_bulk.recv(), if !bulk_closed => take_data_frame(frame, &mut bulk_closed),
                // Every bounded lane is closed, so no future frames can be produced.
                else => {
                    let _ = sender.send(WsMessage::Close(None)).await;
                    break;
                }
            };

            let Some(message) = next_message else {
                continue;
            };

            if !matches!(
                tokio::time::timeout(timeouts.stale_timeout, sender.send(message)).await,
                Ok(Ok(()))
            ) {
                // A send failure means the websocket is gone, so continuing to pull
                // router output would only accumulate work for a dead session.
                break;
            }
            if last {
                let _ = tokio::time::timeout(
                    timeouts.stale_timeout,
                    sender.send(WsMessage::Close(None)),
                )
                .await;
                break;
            }
        }

        let _ = writer_done_tx.send(());
    });

    // The runtime's activity clock tracks the last time we received any frame on the
    // WebSocket. Any inbound frame (Text, Binary, Ping, Pong, Close) resets it. If no frame
    // arrives for the configured stale timeout we assume the connection is half-open (e.g.
    // SSH tunnel died without a TCP close). Managed sessions also ask their watchdog to
    // restart the subprocess.
    let opened_at = Instant::now();
    let mut stale_check = tokio::time::interval(timeouts.stale_check_interval);
    stale_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Burn the first immediate tick so the first stale check fires one
    // interval from now rather than immediately at session start.
    stale_check.tick().await;

    let mut rejected = false;
    loop {
        tokio::select! {
            biased;
            _ = &mut writer_done_rx => break,
            _ = stale_check.tick() => {
                // Breaking out lets `runtime.shutdown()` below unregister the agent and close
                // the writer lane.
                if runtime.should_close(opened_at, &timeouts) {
                    break;
                }
            }
            result = receiver.next() => match result {
                Some(Ok(message)) => {
                    // Any inbound frame (including Pong) resets the
                    // stale timer. The dispatch below happens before
                    // we drop the frame so the runtime can act on it.
                    runtime.activity.touch();
                    match runtime.handle_ws_message(message, &watchdog_registry).await {
                        SessionStep::Continue => {}
                        SessionStep::Close => break,
                        SessionStep::Rejected => {
                            rejected = true;
                            break;
                        }
                    }
                }
                _ => break,
            },
        }
    }

    runtime.shutdown().await;
    if rejected {
        // The session held the last lane senders, so the writer flushes the queued `rejected`
        // frame, closes the socket and ends; the agent then exits, or retries later when the
        // reason was `duplicate_id`.
        if tokio::time::timeout(REJECTION_FLUSH_TIMEOUT, &mut writer_task)
            .await
            .is_err()
        {
            writer_task.abort();
        }
    } else {
        writer_task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_protocol::ids::RequestId;
    use redoor_protocol::wire::agent_auth::{AgentTokenKey, HandshakeNonce};
    use redoor_protocol::wire::identity_key::IdentityKey;
    use tokio::sync::mpsc;

    /// The writer's encoding is the wire format the agent parses.
    #[test]
    fn writer_encodes_typed_frames_as_protocol_json() {
        let frame = ServerToAgent::Cancel {
            id: RequestId::new(5),
            reason: redoor_protocol::wire::partials::CancelReason::Canceled,
        };
        let Some(WsMessage::Text(text)) = encode_frame(&frame) else {
            panic!("control frames are text messages");
        };
        // Agents and fake test agents decode exactly this tag and field.
        assert_eq!(text.as_str(), r#"{"type":"cancel","id":5}"#);
    }

    /// Fresh nonces of a test handshake.
    fn test_nonces() -> HandshakeNonces {
        HandshakeNonces {
            agent: HandshakeNonce::generate(),
            server: HandshakeNonce::generate(),
        }
    }

    /// A session as [`handle_websocket`] creates it, before its `hello`.
    fn session(router_ref: RouterHandle, lanes: ControlLanes) -> SessionRuntime {
        let nonces = test_nonces();
        SessionRuntime {
            owner: "test".to_string(),
            socket_id: SocketId::new(),
            approvals: AgentApprovals::new(
                // Never read: no test asks for an approval.
                redoor_core::paths::AppPaths::for_home("redoor-test", "/nonexistent"),
                router_ref.clone(),
            ),
            router_ref,
            agent_id: None,
            lanes,
            hello_proof: AgentTokenKey::new("token").hello_proof(&nonces),
            handshake: ServerHandshake {
                nonces,
                server_key: IdentityKey::from_seed(&[1; 32]).public_key(),
            },
            remote: ClientAddress {
                peer: "127.0.0.1:1".parse().unwrap(),
                forwarded_for: None,
            },
            watchdog: None,
            terminals: TerminalRegistry::disabled(),
            streams: None,
            activity: ConnectionActivity::new(Duration::from_secs(20)),
        }
    }

    /// A valid `hello` of a managed daemon for the handshake of `runtime`, as raw JSON so
    /// tests can break one part of it.
    fn signed_hello(runtime: &SessionRuntime) -> serde_json::Value {
        let key = IdentityKey::from_seed(&[2; 32]);
        let agent_id = AgentId::parse("dev_abcdefghijklmnopqrst").unwrap();
        let mut hello: serde_json::Value = serde_json::from_str(
            r#"{"type":"hello","agent_id":"dev_abcdefghijklmnopqrst","agent_name":"orphan","os":"linux","arch":"x86_64","hostname":"h","username":"u","cwd":"/","binary":{"version":"0.0.0","git_rev":"r","git_dirty":false,"version_dirty":false,"build_mode":"debug","build_date":"d"},"uid":1000,"is_root":false,"supports_native_open":false,"supports_trash":false,"supports_move_to_trash":false,"spec_hash":"spec"}"#,
        )
        .unwrap();
        hello["token_proof"] = runtime.hello_proof.as_str().into();
        hello["agent_key"] = key.public_key().to_string().into();
        hello["agent_signature"] = key
            .sign_as_agent(
                &runtime.handshake.nonces,
                &runtime.handshake.server_key,
                &agent_id,
            )
            .into();
        hello
    }

    /// Builds a session runtime over a capturing router mailbox.
    fn capture_session(
        agent_id: Option<AgentId>,
    ) -> (
        SessionRuntime,
        mpsc::Receiver<crate::actors::router::RouterEnvelope>,
    ) {
        let (sender, receiver) = mpsc::channel(8);
        let (lanes, _receivers) = ControlLanes::bounded(1, 1);
        let mut runtime = session(RouterHandle::new(sender), lanes);
        runtime.agent_id = agent_id.map(|id| AgentKey::new("test", id));
        (runtime, receiver)
    }

    /// A result frame that does not parse still fails its request, so the caller does not
    /// wait forever for a result that already came.
    #[tokio::test]
    async fn malformed_result_fails_its_request() {
        let agent_id = redoor_core::test_support::test_agent_id("agent");
        let (mut runtime, mut receiver) = capture_session(Some(agent_id.clone()));
        let step = runtime
            .handle_ws_message(
                WsMessage::Text(r#"{"type":"result","id":4}"#.into()),
                &WatchdogRegistry::new(),
            )
            .await;
        // A malformed frame is not a reason to drop the whole connection.
        assert_eq!(step, SessionStep::Continue);
        // The request it names is failed with an internal error.
        assert!(matches!(
            receiver.try_recv().map(|envelope| envelope.message),
            Ok(RouterMsg::RouteResponse(RouteResponse {
                request_id,
                result: CommandOutcome::Error(_),
                ..
            })) if request_id == RequestId::new(4)
        ));
    }

    /// A socket that has not said hello must not reach the router with agent frames, and the
    /// protocol violation closes it: otherwise an authenticated but unidentified socket could
    /// resolve or steer pending requests of whichever agent it guessed.
    #[tokio::test]
    async fn frames_before_hello_close_the_socket() {
        let watchdog_registry = WatchdogRegistry::new();
        let request_id = RequestId::new(1);
        for frame in [
            AgentToServer::Result {
                id: request_id,
                outcome: CommandOutcome::Ok(serde_json::Value::Null),
            },
            AgentToServer::TransferProgress {
                id: request_id,
                transferred_bytes: 1,
                total_bytes: None,
            },
            AgentToServer::PublishRequest { id: request_id },
            AgentToServer::Credit {
                stream: request_id,
                frames: 1,
            },
        ] {
            let (mut runtime, mut receiver) = capture_session(None);
            let step = runtime
                .handle_control_message(frame, &watchdog_registry)
                .await;
            // The socket is dropped instead of waiting for a hello that may never come.
            assert_eq!(step, SessionStep::Close);
            // Nothing may be queued for the router before the hello was accepted.
            assert!(
                receiver
                    .try_recv()
                    .map(|envelope| envelope.message)
                    .is_err()
            );
        }
    }

    /// A registered session routes frames under its own agent id, because frames carry none.
    #[tokio::test]
    async fn registered_session_routes_frames_under_its_own_agent_id() {
        let own = redoor_core::test_support::test_agent_id("own");
        let (mut runtime, mut receiver) = capture_session(Some(own.clone()));
        let socket_id = runtime.socket_id.clone();
        runtime
            .handle_control_message(
                AgentToServer::Result {
                    id: RequestId::new(3),
                    outcome: CommandOutcome::Ok(serde_json::Value::Null),
                },
                &WatchdogRegistry::new(),
            )
            .await;
        // The router sees the session's identity and socket, which it checks for ownership.
        let Ok(RouterMsg::RouteResponse(response)) =
            receiver.try_recv().map(|envelope| envelope.message)
        else {
            panic!("registered session should forward the response");
        };
        assert_eq!(response.agent_id, AgentKey::new("test", own));
        assert_eq!(response.socket_id, socket_id);
    }

    /// A hello that proves the token or its key for another handshake, as from a client that
    /// replayed a captured one, closes the socket before the router ever sees the agent.
    #[tokio::test]
    async fn hello_without_the_handshake_proofs_closes_the_socket() {
        let other = AgentTokenKey::new("token").hello_proof(&test_nonces());
        let signature = IdentityKey::from_seed(&[2; 32]).sign_as_agent(
            &test_nonces(),
            &IdentityKey::from_seed(&[1; 32]).public_key(),
            &AgentId::parse("dev_abcdefghijklmnopqrst").unwrap(),
        );
        for (field, value) in [
            ("token_proof", other.as_str()),
            // Knowing the token does not make up for the missing private key.
            ("agent_signature", signature.as_str()),
        ] {
            let (mut runtime, mut receiver) = capture_session(None);
            let mut hello = signed_hello(&runtime);
            hello[field] = value.into();
            let step = runtime
                .handle_control_message(
                    serde_json::from_value(hello).unwrap(),
                    &WatchdogRegistry::new(),
                )
                .await;
            // Without the proof the socket cannot speak for any agent.
            assert_eq!(step, SessionStep::Close, "{field}");
            // The agent was never registered.
            assert!(receiver.try_recv().is_err());
        }
    }

    /// A managed daemon whose device this server does not manage is refused instead of
    /// showing up as a standalone device, which ends it.
    #[tokio::test]
    async fn daemon_without_a_supervisor_is_rejected() {
        let (mut runtime, mut receiver) = capture_session(None);
        let hello = signed_hello(&runtime);
        let step = runtime
            .handle_control_message(
                serde_json::from_value(hello).unwrap(),
                &WatchdogRegistry::new(),
            )
            .await;
        // The rejection is flushed and the socket closed, which makes the daemon exit.
        assert_eq!(step, SessionStep::Rejected);
        // The router never learns about the daemon, so no external device appears.
        assert!(
            receiver
                .try_recv()
                .map(|envelope| envelope.message)
                .is_err()
        );
    }

    /// A second hello on an accepted connection is a protocol violation, not a re-register.
    #[tokio::test]
    async fn second_hello_closes_the_socket() {
        let (mut runtime, mut receiver) =
            capture_session(Some(redoor_core::test_support::test_agent_id("own")));
        let hello: AgentToServer = serde_json::from_str(
            r#"{"type":"hello","agent_id":"other","agent_name":"other","token_proof":"p","agent_key":"0101010101010101010101010101010101010101010101010101010101010101","agent_signature":"s","os":"linux","arch":"x86_64","hostname":"h","username":"u","cwd":"/","binary":{"version":"0.0.0","git_rev":"r","git_dirty":false,"version_dirty":false,"build_mode":"debug","build_date":"d"},"uid":1000,"is_root":false,"supports_native_open":false,"supports_trash":false,"supports_move_to_trash":false}"#,
        )
        .unwrap();
        let step = runtime
            .handle_control_message(hello, &WatchdogRegistry::new())
            .await;
        // Switching identity mid-connection would let one agent speak for another.
        assert_eq!(step, SessionStep::Close);
        assert!(
            receiver
                .try_recv()
                .map(|envelope| envelope.message)
                .is_err()
        );
    }

    /// Exercises session dispatch under backpressure so completion cleanup cannot be lost.
    #[tokio::test]
    async fn command_response_waits_for_router_capacity_before_routing() {
        let (sender, mut receiver) = mpsc::channel(1);
        let router_ref = RouterHandle::new(sender);
        router_ref
            .send(RouterMsg::CheckPendingUiRefresh)
            .expect("router mailbox filled");
        let agent_id = redoor_core::test_support::test_agent_id("agent");
        let request_id = RequestId::new(42);
        let (lanes, _receivers) = ControlLanes::bounded(1, 1);
        let mut runtime = session(router_ref, lanes);
        runtime.agent_id = Some(AgentKey::new("test", agent_id.clone()));
        let watchdog_registry = WatchdogRegistry::new();
        let response = runtime.handle_control_message(
            AgentToServer::Result {
                id: request_id,
                outcome: CommandOutcome::Ok(serde_json::Value::Null),
            },
            &watchdog_registry,
        );
        tokio::pin!(response);

        // Poll the actual handler to distinguish backpressure from a silently dropped response.
        assert!(futures_util::poll!(&mut response).is_pending());
        // Only the preexisting message may occupy the mailbox while completion is waiting.
        assert!(matches!(
            receiver.recv().await.map(|envelope| envelope.message),
            Some(RouterMsg::CheckPendingUiRefresh)
        ));
        response.await;
        // The completion payload must survive capacity pressure unchanged for transfer cleanup.
        assert!(matches!(
            receiver.recv().await.map(|envelope| envelope.message),
            Some(RouterMsg::RouteResponse(RouteResponse {
                agent_id: received_agent_id,
                request_id: received_request_id,
                socket_id: _,
                result: CommandOutcome::Ok(serde_json::Value::Null),
            })) if received_agent_id == AgentKey::new("test", agent_id) && received_request_id == request_id
        ));
    }

    /// Verifies teardown waits for router capacity instead of dropping the unregistration.
    #[tokio::test]
    async fn shutdown_waits_for_router_capacity_before_unregistering_agent() {
        let (sender, mut receiver) = mpsc::channel(1);
        let router_ref = RouterHandle::new(sender);
        router_ref
            .send(RouterMsg::CheckPendingUiRefresh)
            .expect("router mailbox filled");
        let (lanes, _receivers) = ControlLanes::bounded(1, 1);
        let mut runtime = session(router_ref, lanes);
        let socket_id = runtime.socket_id.clone();
        runtime.agent_id = Some(AgentKey::new(
            "test",
            redoor_core::test_support::test_agent_id("agent"),
        ));

        let shutdown_task = tokio::spawn(runtime.shutdown());
        tokio::task::yield_now().await;

        // A full mailbox must backpressure teardown instead of completing after dropping cleanup.
        assert!(!shutdown_task.is_finished());
        assert!(matches!(
            receiver.recv().await.map(|envelope| envelope.message),
            Some(RouterMsg::CheckPendingUiRefresh)
        ));
        let cleanup = receiver.recv().await.map(|envelope| envelope.message);
        // Releasing one slot must deliver the exact session cleanup that was waiting for capacity.
        assert!(matches!(
            cleanup,
            Some(RouterMsg::UnregisterAgent {
                agent_id,
                socket_id: received_socket_id,
            }) if agent_id == AgentKey::new("test", redoor_core::test_support::test_agent_id("agent")) && received_socket_id == socket_id
        ));
        shutdown_task.await.expect("session shutdown task joined");
    }
}
