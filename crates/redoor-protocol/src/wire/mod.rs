//! Agent <-> server websocket protocol: the control envelope and its framing helpers.
//!
//! Identity is a property of the authenticated connection, not of individual frames: only the
//! first frame (`hello`) names the agent, and every later frame is attributed to whoever owns the
//! socket. Request ids are scoped to one connection and allocated by the server.

pub mod agent_auth;
pub mod command;
pub mod exec;
pub mod handshake;
pub mod identity_key;
pub mod log;
pub mod managed;
pub mod partials;
pub mod policy;
pub mod registration;
pub mod request;
pub mod stream;
pub mod terminal;

use crate::ids::{AgentId, RequestId, SocketId};
use command::Command;
use handshake::RejectReason;
use registration::{AgentCapabilities, AgentIdentity};
use request::{CommandError, CommandOutcome};
use serde::{Deserialize, Deserializer, Serialize, de::Error as _};
use serde_json::value::RawValue;
use std::borrow::Cow;

/// Control frames sent by the server to an agent.
///
/// Split from [`AgentToServer`] so each side matches only the frames it can receive and a new
/// variant cannot be silently ignored by a `_` arm.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerToAgent {
    /// Accepts the agent's `hello`; the connection now speaks for that agent.
    Welcome {
        /// Server-side identity of this connection, shown in diagnostics and the UI.
        connection_id: SocketId,
    },

    /// Refuses the agent's `hello`; the agent must not retry with the same identity.
    Rejected {
        reason: RejectReason,
        message: String,
    },

    /// Ends an accepted connection on purpose (replaced by a newer connection of the same
    /// agent, or the managed agent was stopped). Managed agents exit instead of reconnecting;
    /// standalone agents reconnect with backoff, because being replaced means another machine
    /// uses their id and the server can only detect that while both keep trying.
    Evicted { message: String },

    /// Returns flow-control credit for one agent-to-server stream (download or exec output).
    ///
    /// The agent may have at most the granted number of non-terminal frames in flight per
    /// stream, so one slow consumer stalls only its own stream instead of the shared socket.
    Credit { stream: RequestId, frames: u32 },

    /// Starts a request on the agent; `id` correlates its result and is the id of its stream.
    ///
    /// `credit` is the initial window of an agent-to-server stream (downloads, exec output),
    /// so output starts without a round trip; it is zero for every other command.
    Command {
        id: RequestId,
        credit: u32,
        command: Command,
    },

    /// Orders upload publication against cancellation in the router's authoritative lifecycle.
    PublishDecision { id: RequestId, allowed: bool },

    /// Asks the agent to stop a request-cancelable command, an attachment to a terminal or a
    /// language server, or a log stream; they share one id space per connection.
    ///
    /// Only sent for a command whose frame was already written, so the agent always knows the
    /// id; a cancel for an id the agent has already answered is ignored.
    Cancel {
        id: RequestId,
        #[serde(default, skip_serializing_if = "partials::CancelReason::is_canceled")]
        reason: partials::CancelReason,
    },

    /// Attaches terminal session `session` to stream `stream` of this connection: the agent
    /// sends `ready` (for a running shell), the session's screen, then live output, and
    /// writes input frames of the stream to the shell. Canceling the stream only detaches;
    /// the shell keeps running in the agent process. A newer attach of the same session ends
    /// the older stream.
    TerminalAttach {
        stream: RequestId,
        session: crate::ids::TerminalSessionId,
        size: terminal::TerminalSize,
    },

    /// Resizes the PTY of the session attached to stream `stream`.
    TerminalResize {
        stream: RequestId,
        size: terminal::TerminalSize,
    },

    /// Attaches a window to language server `server` on stream `stream` of this connection:
    /// the agent answers with `ready`, or with a final event and FIN, and both directions
    /// then carry NDJSON JSON-RPC messages. Canceling the stream only detaches. Only
    /// `take_over` replaces another window that is attached, but `window`, a random id of the
    /// page, always replaces its own earlier attachment: a page that reconnects would
    /// otherwise be refused because of its own dead connection.
    LanguageServerAttach {
        stream: RequestId,
        server: crate::ids::LanguageServerId,
        window: uuid::Uuid,
        take_over: bool,
    },

    /// Starts relaying this agent's log events as NDJSON on stream `stream`.
    LogStreamOpen { stream: RequestId },
}

impl ServerToAgent {
    /// Recovers the request id of a `command` frame whose body did not parse.
    ///
    /// Both sides speak the same protocol version, so this only happens through a bug; answering
    /// with a typed error lets the waiting REST caller fail immediately instead of timing out.
    /// Other frame types are not answered because they have no result to correlate.
    pub fn unparsed_command_request_id(text: &str) -> Option<RequestId> {
        probe_request_id(text, "command")
    }
}

/// Reads the `id` of a frame of type `frame_type` whose body did not parse, so the receiver
/// can still fail the one request it belongs to.
fn probe_request_id(text: &str, frame_type: &str) -> Option<RequestId> {
    /// Minimal view of a frame that only needs its tag and correlation id.
    #[derive(Deserialize)]
    struct Probe {
        #[serde(rename = "type")]
        frame_type: String,
        id: Option<RequestId>,
    }

    let probe: Probe = serde_json::from_str(text).ok()?;
    if probe.frame_type == frame_type {
        probe.id
    } else {
        None
    }
}

/// The fields of a `result` frame, read without looking into its payload.
///
/// Every agent frame parses as this, so one pass over the text both tells the frame's type and,
/// for a result, finds its parts.
#[derive(Deserialize)]
struct ResultParts<'a> {
    #[serde(rename = "type", borrow)]
    frame_type: Cow<'a, str>,
    id: Option<RequestId>,
    #[serde(default, borrow, deserialize_with = "present")]
    ok: Option<&'a RawValue>,
    #[serde(default, borrow, deserialize_with = "present")]
    error: Option<&'a RawValue>,
}

/// Reads a field that is there, even as `null`, as `Some`: `"ok":null` is a success without
/// content, not a missing result.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<&'de RawValue>, D::Error> {
    <&RawValue>::deserialize(deserializer).map(Some)
}

/// Control frames sent by an agent to the server. Read them with [`AgentToServer::parse`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentToServer {
    /// First frame of every connection: binds the authenticated socket to a stable agent id
    /// and publishes the metadata the router, UI and detail responses use.
    Hello {
        agent_id: AgentId,
        agent_name: String,
        /// The agent's proof of the token over both handshake nonces (see
        /// [`agent_auth`](crate::wire::agent_auth)). The upgrade proof alone is replayable, so
        /// the session is only accepted once this one matches.
        token_proof: String,
        /// The agent's identity key (see [`identity_key`]), which decides together with the
        /// device id whether the server knows this agent.
        agent_key: identity_key::IdentityPublicKey,
        /// The agent's signature over this handshake, its device id and the server key it saw,
        /// which proves that it holds `agent_key`.
        agent_signature: String,
        /// Platform, account and binary; flattened so the JSON keeps its flat field names, and
        /// boxed because it dwarfs every other frame.
        #[serde(flatten)]
        identity: Box<AgentIdentity>,
        /// Optional features; flattened, and each flag defaults to off.
        #[serde(flatten)]
        capabilities: AgentCapabilities,
        /// Spec hash of a managed daemon's launch settings (see
        /// [`managed`](crate::wire::managed)), so the server only accepts the daemon its latest
        /// ensure step reported. Absent for standalone agents and relays.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        spec_hash: Option<String>,
    },

    /// The one final result of a request: `ok` with the request's response, or `error`. For
    /// streaming commands it follows the stream's data on the same lane, so the receiver has
    /// seen all data when it arrives.
    #[serde(skip_deserializing)]
    Result {
        id: RequestId,
        #[serde(flatten)]
        outcome: CommandOutcome,
    },

    /// Prefix verification of a resumable same-agent copy, kept apart from copied bytes so
    /// hashing never counts towards transfer speed.
    TransferVerification {
        id: RequestId,
        /// Verified prefix length, or the resume offset once `verifying` is false.
        bytes: u64,
        verifying: bool,
    },

    /// Copy byte progress or a later-discovered directory-download tar total.
    ///
    /// Direct uploads and file downloads derive transferred counts from streamed frames.
    /// Directory archives also send this once so the router can set `total_bytes` without
    /// overwriting those counted bytes.
    TransferProgress {
        id: RequestId,
        transferred_bytes: u64,
        total_bytes: Option<u64>,
    },

    /// Requests router authorization before staged upload content can change the destination.
    PublishRequest { id: RequestId },

    /// Returns flow-control credit for one server-to-agent stream (upload, edit, copy
    /// destination, terminal or language server input) as the agent consumes frames, so a slow consumer stalls
    /// only its own stream. Upload streams start with zero credit, so the first grant is also
    /// the agent's signal that its worker is ready for data.
    Credit { stream: RequestId, frames: u32 },

    /// Lifecycle of terminal attach stream `stream` (ready, exit, attach error).
    ///
    /// Sent in the terminal's own frame order, so an exit always follows the output that
    /// preceded it.
    TerminalEvent {
        stream: RequestId,
        event: terminal::TerminalServerMessage,
    },

    /// Lifecycle of language server attach stream `stream`, in the stream's own frame order.
    LanguageServerEvent {
        stream: RequestId,
        event: crate::api::language_servers::LanguageServerEvent,
    },

    /// Every terminal session of the agent process, sent after `hello` and again whenever one
    /// is created, exits or is closed. Sessions outlive connections, so this is how a
    /// restarted server learns them; the whole list replaces what the server knew.
    TerminalSessions {
        sessions: Vec<terminal::TerminalSessionRecord>,
    },

    /// `rd-open` ran in one of the agent's terminals: asks the browsers to show `path`.
    ///
    /// The agent already checked the terminal's token and that the path exists, so the
    /// server only relays it; it is not a request and gets no result.
    OpenPath {
        path: String,
        kind: crate::api::ui_events::OpenPathKind,
    },
}

impl AgentToServer {
    /// Parses one frame.
    ///
    /// Results are read apart from the derived parser, which would copy their payload into
    /// serde's buffer for tagged enums. A response can be many megabytes and this runs on the
    /// connection's reader, where parsing it would hold up every other stream of the agent.
    pub fn parse(text: &str) -> serde_json::Result<Self> {
        let parts: ResultParts<'_> = serde_json::from_str(text)?;
        if parts.frame_type != "result" {
            return serde_json::from_str(text);
        }
        let id = parts
            .id
            .ok_or_else(|| serde_json::Error::missing_field("id"))?;
        let outcome = match (parts.ok, parts.error) {
            (Some(ok), None) => CommandOutcome::Ok(ok.to_owned()),
            (None, Some(error)) => {
                CommandOutcome::Error(serde_json::from_str::<CommandError>(error.get())?)
            }
            _ => {
                return Err(serde_json::Error::custom(
                    "a result needs either `ok` or `error`",
                ));
            }
        };
        Ok(Self::Result { id, outcome })
    }

    /// Recovers the request id of a `result` frame whose body did not parse, so the server
    /// can fail that request instead of leaving its caller waiting.
    pub fn unparsed_result_request_id(text: &str) -> Option<RequestId> {
        probe_request_id(text, "result")
    }

    /// Wire tag of the frame, for logs that must not echo payloads (results can carry file
    /// contents).
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Hello { .. } => "hello",
            Self::Result { .. } => "result",
            Self::TransferVerification { .. } => "transfer_verification",
            Self::TransferProgress { .. } => "transfer_progress",
            Self::PublishRequest { .. } => "publish_request",
            Self::Credit { .. } => "credit",
            Self::TerminalEvent { .. } => "terminal_event",
            Self::LanguageServerEvent { .. } => "language_server_event",
            Self::TerminalSessions { .. } => "terminal_sessions",
            Self::OpenPath { .. } => "open_path",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies server frames keep the exact JSON shape fake agents and agents decode.
    #[test]
    fn server_frames_keep_their_wire_tags() {
        let frames = [
            (
                ServerToAgent::Rejected {
                    reason: RejectReason::DuplicateName,
                    message: "m".to_string(),
                },
                r#"{"type":"rejected","reason":"duplicate_name","message":"m"}"#,
            ),
            (
                ServerToAgent::Evicted {
                    message: "m".to_string(),
                },
                r#"{"type":"evicted","message":"m"}"#,
            ),
            (
                ServerToAgent::Credit {
                    stream: RequestId::new(4),
                    frames: 2,
                },
                r#"{"type":"credit","stream":4,"frames":2}"#,
            ),
            (
                ServerToAgent::Command {
                    id: RequestId::new(1),
                    credit: 0,
                    command: request::ListTrash {}.into(),
                },
                r#"{"type":"command","id":1,"credit":0,"command":{"type":"ListTrash"}}"#,
            ),
            (
                ServerToAgent::PublishDecision {
                    id: RequestId::new(2),
                    allowed: true,
                },
                r#"{"type":"publish_decision","id":2,"allowed":true}"#,
            ),
            (
                ServerToAgent::Cancel {
                    id: RequestId::new(3),
                    reason: crate::wire::partials::CancelReason::Canceled,
                },
                r#"{"type":"cancel","id":3}"#,
            ),
        ];
        for (frame, expected) in frames {
            // Fake agents in the integration tests parse these exact shapes from the raw socket.
            assert_eq!(serde_json::to_string(&frame).unwrap(), expected);
        }
    }

    /// Verifies agent frames carry no agent id, because the connection identifies the agent.
    #[test]
    fn agent_frames_keep_their_wire_tags() {
        let frames = [
            (
                AgentToServer::Result {
                    id: RequestId::new(2),
                    outcome: CommandOutcome::ok(&()),
                },
                r#"{"type":"result","id":2,"ok":null}"#,
            ),
            (
                AgentToServer::Result {
                    id: RequestId::new(9),
                    outcome: CommandOutcome::error(command::CommandErrorKind::NotFound, "missing"),
                },
                r#"{"type":"result","id":9,"error":{"kind":"not_found","message":"missing"}}"#,
            ),
            (
                AgentToServer::TransferProgress {
                    id: RequestId::new(3),
                    transferred_bytes: 4,
                    total_bytes: None,
                },
                r#"{"type":"transfer_progress","id":3,"transferred_bytes":4,"total_bytes":null}"#,
            ),
            (
                AgentToServer::PublishRequest {
                    id: RequestId::new(5),
                },
                r#"{"type":"publish_request","id":5}"#,
            ),
            (
                AgentToServer::Credit {
                    stream: RequestId::new(6),
                    frames: 2,
                },
                r#"{"type":"credit","stream":6,"frames":2}"#,
            ),
            (
                AgentToServer::OpenPath {
                    path: "/home/u/notes.md".to_string(),
                    kind: crate::api::ui_events::OpenPathKind::File,
                },
                r#"{"type":"open_path","path":"/home/u/notes.md","kind":"file"}"#,
            ),
        ];
        for (frame, expected) in frames {
            // The server and fake agents decode these exact tags and field names.
            assert_eq!(serde_json::to_string(&frame).unwrap(), expected);
        }
    }

    /// Verifies results keep their payload as sent and are refused unless they have exactly one
    /// outcome.
    #[test]
    fn results_parse_without_touching_their_payload() {
        let parse = |text: &str| match AgentToServer::parse(text) {
            Ok(AgentToServer::Result { id, outcome }) => Some((id, outcome)),
            _ => None,
        };
        // Field order is free in JSON, and the payload's text reaches the caller unchanged.
        let (id, outcome) = parse(r#"{"ok":{"b": 1, "a":[]},"id":7,"type":"result"}"#).unwrap();
        assert_eq!(id, RequestId::new(7));
        assert!(matches!(outcome, CommandOutcome::Ok(json) if json.get() == r#"{"b": 1, "a":[]}"#));
        // `null` is the success of a command without a response, not a missing outcome.
        assert_eq!(
            parse(r#"{"type":"result","id":7,"ok":null}"#).unwrap().1,
            CommandOutcome::ok(&())
        );
        assert_eq!(
            parse(r#"{"type":"result","id":7,"error":{"kind":"not_found","message":"m"}}"#)
                .unwrap()
                .1,
            CommandOutcome::error(command::CommandErrorKind::NotFound, "m")
        );
        for malformed in [
            r#"{"type":"result","id":7}"#,
            r#"{"type":"result","id":7,"ok":1,"error":{"kind":"not_found","message":"m"}}"#,
            r#"{"type":"result","ok":1}"#,
            r#"{"type":"result","id":7,"error":"m"}"#,
        ] {
            // An ambiguous or incomplete result must fail its request instead of being guessed.
            assert!(AgentToServer::parse(malformed).is_err(), "{malformed}");
        }
        // Other frames still go through the derived parser.
        assert!(matches!(
            AgentToServer::parse(r#"{"type":"credit","stream":6,"frames":2}"#),
            Ok(AgentToServer::Credit { frames: 2, .. })
        ));
    }

    /// Verifies flattening keeps the flat hello JSON that agents and fixtures send.
    #[test]
    fn hello_round_trips_its_flat_json() {
        let json = r#"{"type":"hello","agent_id":"a","agent_name":"n","token_proof":"p","agent_key":"0101010101010101010101010101010101010101010101010101010101010101","agent_signature":"s","os":"linux","arch":"x86_64","hostname":"h","username":"u","cwd":"/home/u","binary":{"version":"0.0.0","git_rev":"r","git_dirty":false,"version_dirty":false,"build_mode":"debug","build_date":"d"},"uid":1000,"is_root":false,"supports_native_open":false,"supports_trash":true,"supports_move_to_trash":false,"supports_upload_preconditions":true,"systemd":{"status":"available"}}"#;
        let hello: AgentToServer = AgentToServer::parse(json).unwrap();
        let AgentToServer::Hello {
            identity,
            capabilities,
            ..
        } = &hello
        else {
            panic!("expected a hello");
        };
        // Flat wire fields land in the nested values, including the renamed directory.
        assert_eq!(identity.default_directory, "/home/u");
        assert_eq!(identity.uid, 1000);
        assert!(capabilities.supports_trash);
        assert!(capabilities.supports_upload_preconditions);
        assert_eq!(
            capabilities.systemd,
            crate::api::systemd::SystemdSupport::Available
        );
        let older = json.replace(r#","supports_upload_preconditions":true"#, "");
        let AgentToServer::Hello { capabilities, .. } = AgentToServer::parse(&older).unwrap()
        else {
            panic!("expected a hello");
        };
        // An older agent omits the capability, so vault writes to it are refused.
        assert!(!capabilities.supports_upload_preconditions);
        let scripted = json.replace(r#","systemd":{"status":"available"}"#, "");
        let AgentToServer::Hello { capabilities, .. } = AgentToServer::parse(&scripted).unwrap()
        else {
            panic!("expected a hello");
        };
        // A scripted agent without the field never gets systemd commands.
        assert!(matches!(
            capabilities.systemd,
            crate::api::systemd::SystemdSupport::Unavailable { .. }
        ));
        // Serializing yields the same flat object the fake agents build by hand.
        assert_eq!(
            serde_json::to_value(&hello).unwrap(),
            serde_json::from_str::<serde_json::Value>(json).unwrap()
        );
    }

    /// Verifies unknown command variants still expose their request id.
    #[test]
    fn unknown_command_frames_still_yield_their_request_id() {
        let unknown = r#"{"type":"command","id":9,"credit":0,"command":{"type":"FutureCommand"}}"#;

        // The variant is unknown to this build, so normal parsing must fail.
        assert!(serde_json::from_str::<ServerToAgent>(unknown).is_err());
        // The correlation id survives so the agent can answer instead of leaving the caller waiting.
        assert_eq!(
            ServerToAgent::unparsed_command_request_id(unknown),
            Some(RequestId::new(9))
        );
        // Non-command frames have no response channel and must not be answered.
        assert_eq!(
            ServerToAgent::unparsed_command_request_id(r#"{"type":"cancel","id":"bad"}"#),
            None
        );
    }
}
