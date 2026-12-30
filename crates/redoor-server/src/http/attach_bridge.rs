//! Relays one browser websocket to one attach stream of an agent, shared by terminals and
//! language servers. Binary frames carry the stream's bytes both ways; text frames from the
//! agent's side carry its lifecycle events.

use crate::actors::router::{EventReceiver, OutboundStream, OutputReceiver};
use axum::extract::ws::{Message as WsMessage, WebSocket};
use futures_util::{Sink, SinkExt, StreamExt, stream::SplitStream};
use redoor_core::websocket::WebSocketTimeouts;
use redoor_protocol::wire::{request::CommandError, stream::StreamChunk};
use serde::Serialize;
use std::{future::Future, time::Duration};
use tokio::sync::{mpsc, watch};

/// Caps websocket frames of attach sockets so one message cannot force a large allocation.
pub(crate) const MAX_ATTACH_MESSAGE_SIZE: usize = 1024 * 1024;
/// How long the last message to a departing window may take. A window that is let go is
/// often the one whose socket is stalled, and it must not keep the bridge alive.
const FINAL_SEND_TIMEOUT: Duration = Duration::from_secs(5);

/// What a lifecycle event from the agent means to the bridge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EventRole {
    /// The attachment exists, so the browser's input may be sent.
    Ready,
    /// Nothing follows; it is sent once the output before it has been relayed.
    Final,
    /// Not the agent's to send.
    Ignored,
}

/// A lifecycle event of one kind of attachment, relayed to the browser as JSON text.
pub(crate) trait AttachEvent: Serialize {
    /// Classifies the event for the bridge.
    fn role(&self) -> EventRole;
}

/// Relays the browser's bytes until it closes; `on_text` applies a text frame and returns
/// whether it was valid.
///
/// Nothing is read before the agent's `ready`, because the agent routes input only once the
/// attachment exists; what is sent meanwhile waits in the socket. Sending waits for credit,
/// which holds the browser back while the other end is slow instead of buffering.
pub(crate) async fn forward_browser_to_agent(
    mut browser: SplitStream<WebSocket>,
    input: &OutboundStream,
    mut ready: watch::Receiver<bool>,
    mut on_text: impl FnMut(&str) -> bool,
) {
    if ready.wait_for(|ready| *ready).await.is_err() {
        return std::future::pending().await;
    }
    while let Some(Ok(frame)) = browser.next().await {
        match frame {
            WsMessage::Binary(bytes) => {
                // Most frames are tiny; copying them keeps a queued frame from pinning the
                // browser socket's whole read buffer.
                let bytes = bytes::Bytes::copy_from_slice(&bytes);
                if input.send_data(bytes, false).await.is_err() {
                    // The attachment is gone; its end reaches the browser the other way.
                    return std::future::pending().await;
                }
            }
            WsMessage::Text(text) => {
                if !on_text(&text) {
                    return;
                }
            }
            WsMessage::Ping(_) | WsMessage::Pong(_) => {}
            WsMessage::Close(_) => return,
        }
    }
}

/// What the agent side produced for the browser.
enum BridgeEvent<E> {
    Released(Option<E>),
    Event(Option<E>),
    /// The newest value of the event that only has one, `None` when it has none left.
    Latest(Option<E>),
    Output(Option<Result<StreamChunk, CommandError>>),
    Keepalive,
}

/// Relays the attach stream until it ends or `released` resolves, with the event that tells
/// the browser why it was let go, if there is one.
///
/// The release is watched next to every send, so a takeover or close interrupts a send stuck
/// on a slow browser, and the browser always learns why it was let go instead of seeing a
/// dropped connection it would answer by attaching again. A stream that ends without a final
/// event (the agent disconnected) closes the socket without one, so the browser does attach
/// again.
pub(crate) async fn forward_agent_to_browser<E, S>(
    mut output: OutputReceiver,
    events: EventReceiver<E>,
    released: impl Future<Output = Option<E>>,
    browser: &mut S,
    timeouts: WebSocketTimeouts,
    ready: watch::Sender<bool>,
) where
    E: AttachEvent + Clone,
    S: Sink<WsMessage> + Unpin,
{
    tokio::pin!(released);
    let EventReceiver {
        lifecycle,
        mut latest,
        // Its owner turned it into the `released` future.
        released: _,
    } = events;
    let mut events = Some(lifecycle);
    let mut is_ready = false;
    let mut ending = None;
    let mut keepalive = timeouts.keepalive_interval();
    loop {
        let next = tokio::select! {
            biased;
            event = &mut released => BridgeEvent::Released(event),
            event = recv_event(&mut events) => BridgeEvent::Event(event),
            // It means nothing to a browser that is not attached yet, or no longer.
            event = recv_latest(&mut latest), if is_ready && ending.is_none() => {
                BridgeEvent::Latest(event)
            }
            chunk = output.recv() => BridgeEvent::Output(chunk),
            _ = keepalive.tick() => BridgeEvent::Keepalive,
        };
        let message = match next {
            BridgeEvent::Released(event) => return finish(browser, event.as_ref()).await,
            BridgeEvent::Event(None) => {
                // A closed channel returns at once on every poll, so the arm turns off.
                events = None;
                continue;
            }
            BridgeEvent::Event(Some(event)) => match event.role() {
                EventRole::Ready => {
                    is_ready = true;
                    let _ = ready.send(true);
                    event_message(&event)
                }
                EventRole::Final => {
                    ending = Some(event);
                    continue;
                }
                EventRole::Ignored => continue,
            },
            BridgeEvent::Latest(Some(event)) => event_message(&event),
            BridgeEvent::Latest(None) => {
                latest = None;
                continue;
            }
            BridgeEvent::Output(Some(Ok(chunk))) if chunk.is_last => {
                if !chunk.data.is_empty()
                    && browser.send(WsMessage::Binary(chunk.data)).await.is_err()
                {
                    return;
                }
                // The event travels before FIN, so it has been received by now.
                if ending.is_none()
                    && let Some(events) = &mut events
                {
                    ending = events.try_recv().ok();
                }
                return finish(browser, ending.as_ref()).await;
            }
            BridgeEvent::Output(Some(Ok(chunk))) => WsMessage::Binary(chunk.data),
            BridgeEvent::Output(Some(Err(_)) | None) => {
                return finish(browser, ending.as_ref()).await;
            }
            BridgeEvent::Keepalive => WsMessage::Ping(bytes::Bytes::new()),
        };
        let sent = tokio::select! {
            biased;
            event = &mut released => return finish(browser, event.as_ref()).await,
            sent = browser.send(message) => sent,
        };
        if sent.is_err() {
            return;
        }
    }
}

/// Next lifecycle event; never resolves once the channel is gone.
async fn recv_event<E>(events: &mut Option<mpsc::Receiver<E>>) -> Option<E> {
    match events {
        Some(events) => events.recv().await,
        None => std::future::pending().await,
    }
}

/// The latest-value event once it changed; never resolves without one.
async fn recv_latest<E: Clone>(latest: &mut Option<watch::Receiver<Option<E>>>) -> Option<E> {
    match latest {
        Some(latest) => {
            latest.changed().await.ok()?;
            latest.borrow_and_update().clone()
        }
        None => std::future::pending().await,
    }
}

/// Encodes one lifecycle event as a text frame.
fn event_message(event: &impl AttachEvent) -> WsMessage {
    let json = serde_json::to_string(event).unwrap_or_default();
    WsMessage::Text(json.into())
}

/// Sends a lifecycle event before the bridge starts, used before the socket is split.
pub(crate) async fn send_event(socket: &mut WebSocket, event: &impl AttachEvent) -> bool {
    socket.send(event_message(event)).await.is_ok()
}

/// Sends the last event, if there is one, and closes the socket, bounded so a stalled
/// browser cannot keep the bridge alive.
async fn finish(browser: &mut (impl Sink<WsMessage> + Unpin), event: Option<&impl AttachEvent>) {
    let _ = tokio::time::timeout(FINAL_SEND_TIMEOUT, async {
        if let Some(event) = event {
            browser.send(event_message(event)).await?;
        }
        browser.send(WsMessage::Close(None)).await
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actors::router::ConnectionStreams;
    use crate::workspaces::AgentKey;
    use redoor_protocol::{api::language_servers::LanguageServerEvent, ids::RequestId};

    /// A browser that takes nothing, such as a sleeping laptop.
    struct StalledBrowser;

    impl Sink<WsMessage> for StalledBrowser {
        type Error = std::convert::Infallible;

        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }

        fn start_send(self: std::pin::Pin<&mut Self>, _: WsMessage) -> Result<(), Self::Error> {
            Ok(())
        }

        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }

        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
    }

    /// A window that lost its attachment gives up its stream although its browser is stuck,
    /// both with a final event and when the stream just ends.
    #[tokio::test(start_paused = true)]
    async fn stalled_browser_does_not_keep_a_released_bridge() {
        for event in [Some(LanguageServerEvent::TakenOver), None] {
            let streams = ConnectionStreams::new(AgentKey::new(
                "test",
                redoor_core::test_support::test_agent_id("agent"),
            ));
            let stream = RequestId::new(1);
            let output = streams.open_detached(stream);
            let mut events = streams.open_language_server_events(stream);
            let released = events.released.take().unwrap();
            streams.deliver_language_server_event(stream, LanguageServerEvent::Ready);
            let (ready, mut is_ready) = watch::channel(false);
            let bridge = tokio::spawn(async move {
                forward_agent_to_browser(
                    output,
                    events,
                    async { released.await.ok() },
                    &mut StalledBrowser,
                    WebSocketTimeouts::production(),
                    ready,
                )
                .await;
            });
            // From here on the bridge is stuck sending the ready event.
            is_ready.wait_for(|ready| *ready).await.unwrap();
            if let Some(event) = event {
                streams.deliver_language_server_event(stream, event);
            }
            streams.deliver(StreamChunk::data(stream, Vec::new(), true));
            // The slot is limited per connection, so a dead socket must not hold it.
            tokio::time::timeout(FINAL_SEND_TIMEOUT * 2, bridge)
                .await
                .expect("the bridge ends on its own")
                .unwrap();
        }
    }
}
