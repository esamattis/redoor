//! What terminals and language servers share when a window attaches: the routing of inbound
//! stream frames to the attachment and the connection resources one attachment uses.
//!
//! An attachment is one stream of the connection. Its input goes straight from the reader to
//! the attachment, and its output uses the interactive lane, so neither passes through the
//! runtime mailbox nor queues behind a download.

use crate::runtime::responder::ControlSender;
use crate::transfers::stream::OutputCredits;
use redoor_core::log;
use redoor_protocol::{
    ids::RequestId,
    wire::{
        log::Level,
        stream::{INTERACTIVE_CREDIT_WINDOW_FRAMES, StreamChunk, receive_queue_frames},
        terminal::TerminalSize,
    },
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use tokio::sync::mpsc;

/// Pending resizes per attachment; resizes are rare, and a full queue only drops a stale size.
const RESIZE_QUEUE_SIZE: usize = 4;

/// Input queues of one attachment, fed by the connection reader.
struct AttachRoute {
    input: mpsc::Sender<StreamChunk>,
    resize: mpsc::Sender<TerminalSize>,
}

/// Routes inbound input frames and terminal resizes to the attachments they belong to.
///
/// Shared by the connection reader (frames), the runtime (resizes) and the sessions, so input
/// never passes through the runtime mailbox.
#[derive(Clone, Default)]
pub(crate) struct AttachInputs {
    routes: Arc<Mutex<RouteTable>>,
}

/// The routes plus a serial per route, so an attachment that is still tearing down can
/// never unroute a newer one that reuses its stream id.
#[derive(Default)]
struct RouteTable {
    routes: HashMap<RequestId, (u64, AttachRoute)>,
    next_serial: u64,
}

/// Input of one attachment; dropping it unroutes the stream.
pub(crate) struct AttachInput {
    inputs: AttachInputs,
    stream: RequestId,
    serial: u64,
    pub(crate) frames: mpsc::Receiver<StreamChunk>,
    /// New sizes of a terminal; a language server has none.
    pub(crate) resizes: mpsc::Receiver<TerminalSize>,
}

impl Drop for AttachInput {
    /// Unroutes the stream so late frames are dropped instead of queued for nobody, unless a
    /// newer attachment already owns the stream id.
    fn drop(&mut self) {
        let mut table = self.inputs.table();
        if table
            .routes
            .get(&self.stream)
            .is_some_and(|(serial, _)| *serial == self.serial)
        {
            table.routes.remove(&self.stream);
        }
    }
}

impl AttachInputs {
    /// Locks the table, tolerating poison because every operation leaves it consistent.
    fn table(&self) -> std::sync::MutexGuard<'_, RouteTable> {
        self.routes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Routes stream `stream` to a new attachment.
    pub(crate) fn open(&self, stream: RequestId) -> AttachInput {
        let (input, frames) = mpsc::channel(receive_queue_frames(INTERACTIVE_CREDIT_WINDOW_FRAMES));
        let (resize, resizes) = mpsc::channel(RESIZE_QUEUE_SIZE);
        let mut table = self.table();
        table.next_serial = table.next_serial.wrapping_add(1);
        let serial = table.next_serial;
        table
            .routes
            .insert(stream, (serial, AttachRoute { input, resize }));
        drop(table);
        AttachInput {
            inputs: self.clone(),
            stream,
            serial,
            frames,
            resizes,
        }
    }

    /// Hands `chunk` to its attachment, or returns it when the stream is not one.
    ///
    /// The server sends at most its credit window, so a full queue is a protocol violation;
    /// it unroutes only that attachment, which then ends.
    pub(crate) fn deliver(&self, chunk: StreamChunk) -> Option<StreamChunk> {
        let mut table = self.table();
        let Some((_, route)) = table.routes.get(&chunk.request_id) else {
            return Some(chunk);
        };
        let stream = chunk.request_id;
        if let Err(mpsc::error::TrySendError::Full(_)) = route.input.try_send(chunk) {
            log!(
                Level::Warning,
                "Attachment input exceeded its flow-control credit: stream={}",
                stream
            );
            table.routes.remove(&stream);
        }
        None
    }

    /// Queues a resize for terminal `stream`; resizes for unknown terminals are ignored.
    pub(crate) fn resize(&self, stream: RequestId, size: TerminalSize) {
        if let Some((_, route)) = self.table().routes.get(&stream) {
            let _ = route.resize.try_send(size);
        }
    }
}

/// Connection resources one attachment uses.
pub(crate) struct AttachLink {
    pub(crate) stream: RequestId,
    /// Interactive lane for output frames and lifecycle events, in one order.
    pub(crate) interactive: ControlSender,
    /// Control lane for input credit grants.
    pub(crate) control: ControlSender,
    pub(crate) credits: OutputCredits,
    pub(crate) input: AttachInput,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An attachment still tearing down must not unroute a newer one with the same id.
    #[test]
    fn stale_input_drop_keeps_the_newer_route() {
        let inputs = AttachInputs::default();
        let stream = RequestId::new(3);
        let old = inputs.open(stream);
        let mut new = inputs.open(stream);
        drop(old);
        let chunk = StreamChunk::data(stream, b"k".to_vec(), false);
        // The newer attachment still receives its input after the old one went away.
        assert!(inputs.deliver(chunk).is_none());
        assert!(new.frames.try_recv().is_ok());
    }
}
