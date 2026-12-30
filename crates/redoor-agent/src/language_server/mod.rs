//! Language servers for the editor, running next to the project's files.
//!
//! A server belongs to the agent process (see [`registry`]) and starts only on request. The
//! agent is its LSP client (see [`proxy`] and [`session`]); an editor window attaches through
//! one stream of the connection, gets the server as if it were its own, and leaves it running
//! when it goes. Servers nobody uses stop by themselves.

mod activity;
mod diagnostics;
mod discovery;
mod file_watch;
mod framing;
mod logs;
mod process;
mod proxy;
pub(crate) mod registry;
mod session;
mod usage;

use crate::runtime::attachments::{AttachInput, AttachLink};
use crate::runtime::responder::{ControlSender, OutboundFrame};
use crate::transfers::stream::StreamWriter;
use bytes::Bytes;
use framing::LineDecoder;
use redoor_core::{log, stream_credit::CreditLedger};
use redoor_protocol::{
    api::language_servers::{LanguageServerActivity, LanguageServerEvent, LanguageServerStatus},
    ids::RequestId,
    wire::{
        AgentToServer,
        log::Level,
        stream::{INTERACTIVE_CREDIT_WINDOW_FRAMES, StreamChunk},
    },
};
use session::{AttachRefused, AttachedWindow, ServerHandle};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

/// Who attaches to a language server and how.
#[derive(Debug, Clone, Copy)]
pub(crate) struct AttachRequest {
    /// Random id of the browser page. A page that reconnects replaces its own attachment,
    /// whose dead connection may not have been noticed yet.
    pub(crate) window: uuid::Uuid,
    /// Whether another window that is attached is replaced too.
    pub(crate) take_over: bool,
}

/// Serves one window on the link's stream until the server cancels it, the connection ends,
/// another window takes over or the language server stops.
///
/// The stream always ends with FIN after the final event, so the server knows no frame of it
/// follows.
pub(crate) async fn attach(
    link: AttachLink,
    server: ServerHandle,
    request: AttachRequest,
    cancel: CancellationToken,
) {
    let AttachLink {
        stream,
        interactive,
        control,
        credits,
        input,
    } = link;
    let mut writer = StreamWriter::new(
        interactive,
        stream,
        credits.register_with_window(stream, INTERACTIVE_CREDIT_WINDOW_FRAMES),
    );
    let ending = match server.attach(request).await {
        Err(AttachRefused::InUse) => Some(LanguageServerEvent::InUse),
        Err(AttachRefused::Stopped) => Some(stopped_event(&server)),
        Ok(window) => {
            send_event(&mut writer, stream, LanguageServerEvent::Ready).await;
            serve(window, input, &mut writer, &control, stream, cancel).await
        }
    };
    if let Some(event) = ending {
        send_event(&mut writer, stream, event).await;
    }
    writer.send(Bytes::new(), true).await;
}

/// The final event for attaching to a run that is over.
fn stopped_event(server: &ServerHandle) -> LanguageServerEvent {
    match server.info().status {
        LanguageServerStatus::Stopped {
            reason, message, ..
        } => LanguageServerEvent::Stopped {
            reason: Some(reason),
            message,
        },
        LanguageServerStatus::Starting | LanguageServerStatus::Running => gone(),
    }
}

/// The event of an attach whose server is unknown, such as after the agent restarted.
pub(crate) fn gone() -> LanguageServerEvent {
    LanguageServerEvent::Stopped {
        reason: None,
        message: "Language server no longer exists".to_string(),
    }
}

/// Relays between an attached window and the stream; returns the final event, or `None` when
/// the window left by itself.
async fn serve(
    window: AttachedWindow,
    input: AttachInput,
    writer: &mut StreamWriter,
    control: &ControlSender,
    stream: RequestId,
    cancel: CancellationToken,
) -> Option<LanguageServerEvent> {
    let AttachedWindow {
        output,
        activity,
        released,
        input: messages,
    } = window;
    // Events spend no credit, so they pass output that waits for a slow window.
    let events = writer.lane().clone();
    tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        event = forward_output(output, released, writer) => event,
        () = forward_activity(activity, events, stream) => None,
        () = forward_input(input, messages, control, stream) => None,
    }
}

/// Tells the window what the server is busy with: the current value first, then every change.
/// A slow connection skips values but never the latest one. Only returns when the connection
/// is gone.
async fn forward_activity(
    mut activity: watch::Receiver<Option<LanguageServerActivity>>,
    lane: ControlSender,
    stream: RequestId,
) {
    loop {
        let event = LanguageServerEvent::Activity {
            activity: activity.borrow_and_update().clone(),
        };
        let event = AgentToServer::LanguageServerEvent { stream, event };
        if lane.send(OutboundFrame::message(event)).await.is_err() {
            return;
        }
        if activity.changed().await.is_err() {
            // The run is over; the final event follows from the session.
            return std::future::pending().await;
        }
    }
}

/// Sends the session's output to the window until the session lets the window go.
async fn forward_output(
    mut output: mpsc::Receiver<Bytes>,
    mut released: oneshot::Receiver<LanguageServerEvent>,
    writer: &mut StreamWriter,
) -> Option<LanguageServerEvent> {
    loop {
        // Waiting for output or for credit must not hide a takeover or stop.
        tokio::select! {
            biased;
            event = &mut released => return event.ok(),
            sent = send_next(&mut output, writer) => if !sent {
                return released.await.ok();
            }
        }
    }
}

/// Sends the next piece of output; returns whether there may be more.
async fn send_next(output: &mut mpsc::Receiver<Bytes>, writer: &mut StreamWriter) -> bool {
    match output.recv().await {
        Some(piece) => writer.send(piece, false).await,
        None => false,
    }
}

/// Hands the window's messages to the session and returns credit once they were taken, so a
/// server that reads slowly holds the window back. Returns when the input route is gone or
/// broke the message bound, which ends the attachment.
async fn forward_input(
    mut input: AttachInput,
    messages: mpsc::Sender<Bytes>,
    control: &ControlSender,
    stream: RequestId,
) {
    let mut decoder = LineDecoder::new();
    let mut ledger = CreditLedger::default();
    while let Some(chunk) = input.frames.recv().await {
        let consumes_credit = chunk.consumes_credit();
        decoder.push(&chunk.data);
        loop {
            match decoder.next() {
                Ok(None) => break,
                Ok(Some(message)) => {
                    if messages.send(message).await.is_err() {
                        // The session let the window go; the output side reports why.
                        return std::future::pending().await;
                    }
                }
                Err(error) => {
                    log!(
                        Level::Warning,
                        "Ended a language server attachment: stream={}, error={}",
                        stream,
                        error
                    );
                    return;
                }
            }
        }
        if let Some(frames) = ledger.drained(consumes_credit) {
            let grant = AgentToServer::Credit { stream, frames };
            let _ = control.send(OutboundFrame::message(grant)).await;
        }
    }
}

/// Sends one lifecycle event on the attachment's own lane, ordered with its output.
async fn send_event(writer: &mut StreamWriter, stream: RequestId, event: LanguageServerEvent) {
    writer
        .send_message(AgentToServer::LanguageServerEvent { stream, event })
        .await;
}

/// Answers an attach the agent cannot honor with a final event and FIN, so the browser shows
/// the reason instead of attaching again.
///
/// Both frames are exempt from credit, so no credit registration is needed for a stream that
/// never started.
pub(crate) async fn refuse(
    interactive: ControlSender,
    stream: RequestId,
    event: LanguageServerEvent,
) {
    let event = AgentToServer::LanguageServerEvent { stream, event };
    if interactive
        .send(OutboundFrame::message(event))
        .await
        .is_ok()
    {
        let _ = interactive
            .send(OutboundFrame::stream(StreamChunk::data(
                stream,
                Vec::new(),
                true,
            )))
            .await;
    }
}
