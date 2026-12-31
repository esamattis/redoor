//! One language server run: the task that owns the process, its protocol state and at most
//! one attached window.
//!
//! All state changes happen inside the task's loop, so attaching, taking over, stopping and
//! timing out are atomic with respect to messages. The loop never waits for one peer while
//! holding up another: a slow window delays the server's output only until it is replaced,
//! and a server that does not read delays only the window's input.

use super::AttachRequest;
use super::activity::ActivityPublisher;
use super::diagnostics::{DiagnosticsBridge, DiagnosticsReport};
use super::file_watch::{FileChange, change_params, watch_files};
use super::framing::{ServerDecoder, ServerFrame, header};
use super::logs::ServerLogs;
use super::process::{ProcessTree, ServerIo};
use super::proxy::{self, Proxy, ServerSignal};
use super::usage::UsageSampler;
use bytes::Bytes;
use nix::sys::signal::Signal;
use redoor_core::log;
use redoor_protocol::{
    api::language_servers::{
        LanguageServerActivity, LanguageServerEvent, LanguageServerInfo, LanguageServerLogSource,
        LanguageServerStatus, LanguageServerStopReason, LanguageServerTimeouts,
    },
    ids::UnixTimestampMillis,
    wire::{log::Level, stream::MAX_TRANSFER_FRAME_PAYLOAD_BYTES},
};
use serde_json::value::RawValue;
use std::collections::{HashSet, VecDeque};
use std::num::NonZeroU32;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinSet;
use tokio::time::Instant;

/// How long a server may take to answer `initialize`.
pub(crate) const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a stopping server may take to answer `shutdown`.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
/// How long it may then take to exit, and again after being asked with a signal.
const EXIT_GRACE: Duration = Duration::from_secs(1);
/// How long a server that closed its output has to exit, which tells why it did.
const EXIT_STATUS_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a failed server's remaining stderr is waited for.
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
/// Frames queued for a window. Frames of one message share its memory, so this bounds a
/// slow window to a few messages.
const WINDOW_QUEUE: usize = 8;
/// Bytes and messages waiting for a slow window at which the server's output is no longer read.
/// Reading on until then is what lets newer diagnostics replace waiting ones. One message may
/// exceed the bytes.
const MAX_WINDOW_BACKLOG_BYTES: usize = 1024 * 1024;
const MAX_WINDOW_BACKLOG_MESSAGES: usize = 64;
/// Messages queued for a server that reads slowly. Answers to the server's own requests go
/// there even then, so a server that asks without ever reading has to be given up.
const MAX_SERVER_BACKLOG: usize = 1024;
/// Commands queued for the session task.
const COMMAND_QUEUE: usize = 16;

/// Requests to the session task from the registry and attachments.
enum SessionCommand {
    Attach {
        request: AttachRequest,
        reply: oneshot::Sender<Option<AttachedWindow>>,
    },
    /// Ends the run; the status tells when the process is gone.
    Stop,
}

/// The attachment's end of the session; dropping it detaches the window.
pub(crate) struct AttachedWindow {
    /// NDJSON for the window, in pieces of at most one stream frame.
    pub(crate) output: mpsc::Receiver<Bytes>,
    /// What the server is busy with, starting with the current value.
    pub(crate) activity: watch::Receiver<Option<LanguageServerActivity>>,
    /// The final event, sent apart from the output so a full queue cannot hide it.
    pub(crate) released: oneshot::Receiver<LanguageServerEvent>,
    /// Whole messages from the window.
    pub(crate) input: mpsc::Sender<Bytes>,
}

/// Why no window could be attached.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AttachRefused {
    InUse,
    /// The run is over.
    Stopped,
}

/// The registry's handle to one run. It outlives the process, so a stopped server can still
/// be listed with its log.
#[derive(Clone)]
pub(crate) struct ServerHandle {
    commands: mpsc::Sender<SessionCommand>,
    info: watch::Receiver<LanguageServerInfo>,
    pub(crate) logs: ServerLogs,
    pub(crate) tree: Option<ProcessTree>,
    pub(crate) usage: Arc<Mutex<UsageSampler>>,
    /// Set once the run is ending for any reason, while the status still says that the
    /// process runs.
    stopping: Arc<AtomicBool>,
}

impl ServerHandle {
    /// The run as it is listed, without its resource use.
    pub(crate) fn info(&self) -> LanguageServerInfo {
        self.info.borrow().clone()
    }

    /// Follows the listed state, so tests can wait for it instead of sleeping.
    #[cfg(test)]
    pub(crate) fn watch_info(&self) -> watch::Receiver<LanguageServerInfo> {
        self.info.clone()
    }

    /// Whether the process is gone.
    pub(crate) fn is_stopped(&self) -> bool {
        matches!(
            self.info.borrow().status,
            LanguageServerStatus::Stopped { .. }
        )
    }

    /// Whether the run is ending.
    pub(crate) fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::Acquire)
    }

    /// Attaches a window; only its own earlier attachment is replaced without `take_over`.
    pub(crate) async fn attach(
        &self,
        request: AttachRequest,
    ) -> Result<AttachedWindow, AttachRefused> {
        let (reply, attached) = oneshot::channel();
        self.commands
            .send(SessionCommand::Attach { request, reply })
            .await
            .map_err(|_| AttachRefused::Stopped)?;
        attached
            .await
            .map_err(|_| AttachRefused::Stopped)?
            .ok_or(AttachRefused::InUse)
    }

    /// Stops the server and waits until its processes are gone.
    pub(crate) async fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        let _ = self.commands.send(SessionCommand::Stop).await;
        // Whoever stopped it first, the task ends with this status.
        let _ = self
            .info
            .clone()
            .wait_for(|info| matches!(info.status, LanguageServerStatus::Stopped { .. }))
            .await;
    }
}

/// A run that could not even start its process, kept like a stopped one so its log and
/// message explain it.
pub(crate) fn failed_to_start(
    mut info: LanguageServerInfo,
    logs: ServerLogs,
    message: String,
) -> ServerHandle {
    logs.redoor(&message);
    info.status = LanguageServerStatus::Stopped {
        reason: LanguageServerStopReason::Failed,
        message,
        at: UnixTimestampMillis::now(),
    };
    ServerHandle {
        commands: mpsc::channel(1).0,
        info: watch::channel(info).1,
        logs,
        tree: None,
        usage: Arc::default(),
        stopping: Arc::default(),
    }
}

/// Configuration that shapes how a session talks to its server process.
pub(crate) struct SessionConfig {
    pub(crate) settings: serde_json::Value,
    pub(crate) settings_sections: Vec<String>,
    pub(crate) watch_files: bool,
    pub(crate) watch_extensions: HashSet<String>,
}

/// Creates the session task of a started process. `info` describes it as starting.
pub(crate) fn spawn_session(
    info: LanguageServerInfo,
    config: SessionConfig,
    io: ServerIo,
    logs: ServerLogs,
) -> ServerHandle {
    let (commands_tx, commands) = mpsc::channel(COMMAND_QUEUE);
    let mut proxy = Proxy::new(
        info.project_root.clone(),
        config.settings,
        config.settings_sections,
    );
    let initialize = proxy.initialize();
    let timeouts = info.timeouts;
    let (info_tx, info_rx) = watch::channel(info);
    let (to_server, server_input) = mpsc::channel(1);
    let (server_output, from_server) = mpsc::channel(1);
    let (stderr_done, stderr) = oneshot::channel();
    let mut tasks = JoinSet::new();
    tasks.spawn(write_server(io.stdin, server_input));
    tasks.spawn(read_server(io.stdout, server_output));
    let stderr_logs = logs.clone();
    tasks.spawn(async move {
        stderr_logs.follow_stderr(io.stderr).await;
        let _ = stderr_done.send(());
    });
    let now = Instant::now();
    let stopping = Arc::new(AtomicBool::new(false));
    let session = Session {
        stopping: stopping.clone(),
        watch_files: config.watch_files,
        watch_extensions: config.watch_extensions,
        commands,
        info: info_tx,
        logs: logs.clone(),
        proxy,
        diagnostics: DiagnosticsBridge::default(),
        activity: ActivityPublisher::new(),
        to_server: Some(to_server),
        server_backlog: VecDeque::from([initialize]),
        from_server: Some(from_server),
        exit: Some(io.exit),
        stderr: Some(stderr),
        tree: io.tree,
        window: None,
        window_backlog: WindowBacklog::default(),
        file_changes: None,
        attached: watch::channel(false).0,
        initialize_deadline: Some(now + INITIALIZE_TIMEOUT),
        exit_deadline: None,
        timeouts,
        last_used: now,
        detached_since: Some(now),
        tasks,
    };
    let handle = ServerHandle {
        commands: commands_tx,
        info: info_rx,
        logs,
        tree: io.tree,
        usage: Arc::default(),
        stopping,
    };
    tokio::spawn(session.run());
    handle
}

/// The attached window as the session sees it.
struct Window {
    /// The page it belongs to.
    id: uuid::Uuid,
    output: mpsc::Sender<Bytes>,
    released: oneshot::Sender<LanguageServerEvent>,
    input: mpsc::Receiver<Bytes>,
}

/// One message that waits for the window.
struct WaitingMessage {
    /// What was not sent yet.
    rest: Bytes,
    /// Set for diagnostics that may still be replaced; `None` once a piece was sent, because
    /// removing the rest would corrupt the stream.
    report: Option<DiagnosticsReport>,
}

/// Messages that wait for room in the window's queue. They are kept whole until they are
/// sent, so outdated diagnostics can be taken out without cutting a message.
#[derive(Default)]
struct WindowBacklog {
    messages: VecDeque<WaitingMessage>,
}

impl WindowBacklog {
    /// Whether nothing waits.
    fn is_empty(&self) -> bool {
        self.messages.is_empty()
    }

    /// Whether more of the server's output may be read, which bounds the memory a slow window
    /// takes.
    fn has_room(&self) -> bool {
        let bytes: usize = self.messages.iter().map(|waiting| waiting.rest.len()).sum();
        self.messages.len() < MAX_WINDOW_BACKLOG_MESSAGES && bytes < MAX_WINDOW_BACKLOG_BYTES
    }

    /// Adds a message. Diagnostics take the place of waiting ones they make outdated, and are
    /// dropped when they are outdated themselves.
    fn push(&mut self, message: Bytes, report: Option<DiagnosticsReport>) {
        if let Some(report) = &report {
            let mut waiting = self.messages.iter().filter_map(|old| old.report.as_ref());
            if waiting.any(|old| report.is_refused_after(old)) {
                return;
            }
            self.messages
                .retain(|old| !old.report.as_ref().is_some_and(|old| report.replaces(old)));
        }
        self.messages.push_back(WaitingMessage {
            rest: message,
            report,
        });
    }

    /// Takes the next piece of at most one stream frame, which shares the message's memory.
    fn next_piece(&mut self) -> Option<Bytes> {
        let message = self.messages.front_mut()?;
        message.report = None;
        let length = message.rest.len().min(MAX_TRANSFER_FRAME_PAYLOAD_BYTES);
        let piece = message.rest.split_to(length);
        if message.rest.is_empty() {
            self.messages.pop_front();
        }
        Some(piece)
    }

    /// Forgets everything, because the window it was for is gone.
    fn clear(&mut self) {
        self.messages.clear();
    }
}

/// One item of the server's stdout.
enum ServerOutput {
    Frame(ServerFrame),
    /// Decoding stopped for the reason given.
    Broken(String),
}

/// Why a run ends.
struct Stop {
    reason: LanguageServerStopReason,
    message: String,
}

impl Stop {
    /// The server did not do what a language server does.
    fn failed(message: impl Into<String>) -> Self {
        Self {
            reason: LanguageServerStopReason::Failed,
            message: message.into(),
        }
    }
}

/// The loop's state. Only the task touches it.
struct Session {
    /// Shared with the handles.
    stopping: Arc<AtomicBool>,
    watch_files: bool,
    watch_extensions: HashSet<String>,
    commands: mpsc::Receiver<SessionCommand>,
    info: watch::Sender<LanguageServerInfo>,
    logs: ServerLogs,
    proxy: Proxy,
    /// Only used for a server that does not push diagnostics itself.
    diagnostics: DiagnosticsBridge,
    activity: ActivityPublisher,
    /// The stdin writer; `None` once stdin is closed.
    to_server: Option<mpsc::Sender<Bytes>>,
    /// Messages that wait for the stdin writer.
    server_backlog: VecDeque<Bytes>,
    /// `None` once stdout is closed.
    from_server: Option<mpsc::Receiver<ServerOutput>>,
    /// How the process ended, `None` once received.
    exit: Option<oneshot::Receiver<String>>,
    /// Resolves when stderr is closed.
    stderr: Option<oneshot::Receiver<()>>,
    tree: Option<ProcessTree>,
    window: Option<Window>,
    window_backlog: WindowBacklog,
    /// Changes made outside the editor; `None` for a server that notices them itself.
    file_changes: Option<mpsc::Receiver<Vec<FileChange>>>,
    /// Pauses the file watcher while nobody looks at the results.
    attached: watch::Sender<bool>,
    /// When an unanswered `initialize` fails the run; `None` once answered.
    initialize_deadline: Option<Instant>,
    /// When a server that closed its output but still runs is given up.
    exit_deadline: Option<Instant>,
    /// The user's limits for stopping the server by itself.
    timeouts: LanguageServerTimeouts,
    last_used: Instant,
    /// `None` while a window is attached.
    detached_since: Option<Instant>,
    /// Pipe and watcher tasks, aborted with the session.
    tasks: JoinSet<()>,
}

impl Session {
    /// Serves the run until something ends it, then ends the process and reports why.
    async fn run(mut self) {
        let stop = loop {
            if let Some(stop) = self.step().await {
                break stop;
            }
        };
        // A start must not hand this run out any more, though its process still exits.
        self.stopping.store(true, Ordering::Release);
        self.end_process(&stop).await;
        self.finish(stop).await;
    }

    /// Handles one event. Commands come first, so a takeover or stop never waits behind
    /// traffic; the server's output comes last, so it cannot starve the window's input.
    async fn step(&mut self) -> Option<Stop> {
        let deadline = self.next_deadline();
        let window_may_send = self.server_backlog.is_empty() && !self.proxy.window_waits();
        let (output, input) = match &mut self.window {
            Some(window) => (Some(&window.output), Some(&mut window.input)),
            None => (None, None),
        };
        tokio::select! {
            biased;
            command = self.commands.recv() => self.handle_command(command),
            exit = recv_once(&mut self.exit) => Some(self.exited(exit)),
            () = sleep_until(deadline) => self.deadline_passed(),
            () = closed(output) => {
                self.detach();
                None
            }
            permit = reserve(self.to_server.as_ref()), if !self.server_backlog.is_empty() => {
                self.send_to_server(permit);
                None
            }
            permit = reserve(output), if !self.window_backlog.is_empty() => {
                self.send_to_window(permit);
                None
            }
            message = recv(input), if window_may_send => {
                self.handle_window_message(message);
                None
            }
            changes = recv(self.file_changes.as_mut()) => {
                self.files_changed(changes);
                None
            }
            output = recv(self.from_server.as_mut()), if self.window_backlog.has_room() => {
                self.handle_server_output(output)
            }
        }
    }

    /// When the server has gone unused for too long; `None` if it may forever.
    fn idle_deadline(&self) -> Option<Instant> {
        Some(self.last_used + minutes(self.timeouts.idle_minutes?))
    }

    /// When a window has been missing for too long; `None` while one is attached or if it
    /// may be missing forever.
    fn detached_deadline(&self) -> Option<Instant> {
        Some(self.detached_since? + minutes(self.timeouts.detached_minutes?))
    }

    /// The next moment something has to happen by itself, if there is one.
    fn next_deadline(&self) -> Option<Instant> {
        [
            self.initialize_deadline,
            self.exit_deadline,
            self.detached_deadline(),
            self.idle_deadline(),
            self.diagnostics.deadline(),
            self.activity.deadline(),
        ]
        .into_iter()
        .flatten()
        .min()
    }

    /// Acts on whatever deadline has passed.
    fn deadline_passed(&mut self) -> Option<Stop> {
        let now = Instant::now();
        let passed = |deadline: Option<Instant>| deadline.is_some_and(|deadline| deadline <= now);
        if passed(self.initialize_deadline) {
            return Some(Stop::failed(format!(
                "Did not answer the initialize request within {} seconds",
                INITIALIZE_TIMEOUT.as_secs()
            )));
        }
        if passed(self.exit_deadline) {
            return Some(Stop::failed("Closed its output without exiting"));
        }
        if let Some(limit) = self.timeouts.detached_minutes
            && passed(self.detached_deadline())
        {
            return Some(Stop {
                reason: LanguageServerStopReason::Detached,
                message: format!(
                    "No editor window was attached for {}",
                    describe_minutes(limit)
                ),
            });
        }
        if let Some(limit) = self.timeouts.idle_minutes
            && passed(self.idle_deadline())
        {
            return Some(Stop {
                reason: LanguageServerStopReason::Idle,
                message: format!("Not used for {}", describe_minutes(limit)),
            });
        }
        self.publish_activity();
        if let Some(query) = self.diagnostics.next(self.proxy.documents()) {
            let request = self.proxy.diagnostics(query);
            self.server_backlog.push_back(request);
        }
        None
    }

    /// Applies one command; returns why the run ends, if it does.
    fn handle_command(&mut self, command: Option<SessionCommand>) -> Option<Stop> {
        match command {
            Some(SessionCommand::Attach { request, reply }) => {
                let _ = reply.send(self.attach(request));
            }
            Some(SessionCommand::Stop) => {
                return Some(Stop {
                    reason: LanguageServerStopReason::Requested,
                    message: "Stopped on request".into(),
                });
            }
            // Every handle is gone, so nobody can reach the server any more.
            None => return Some(Stop::failed("Lost by the agent")),
        }
        None
    }

    /// Attaches a window, or returns `None` when another one is attached and stays.
    fn attach(&mut self, request: AttachRequest) -> Option<AttachedWindow> {
        // Commands are handled first, so the end of an attachment may still be unnoticed.
        if self
            .window
            .as_ref()
            .is_some_and(|window| window.output.is_closed())
        {
            self.detach();
        }
        let reconnects = self
            .window
            .as_ref()
            .is_some_and(|window| window.id == request.window);
        if self.window.is_some() && !request.take_over && !reconnects {
            return None;
        }
        match self.release_window() {
            // Its page would take an event about a takeover for one by another window.
            Some(_) if reconnects => self.logs.redoor("The editor window reconnected"),
            Some(previous) => {
                self.logs.redoor("Another editor window took over");
                let _ = previous.released.send(LanguageServerEvent::TakenOver);
            }
            None => self.logs.redoor("An editor window attached"),
        }
        let (output_tx, output) = mpsc::channel(WINDOW_QUEUE);
        let (input_tx, input) = mpsc::channel(1);
        let (released_tx, released) = oneshot::channel();
        self.window = Some(Window {
            id: request.window,
            output: output_tx,
            released: released_tx,
            input,
        });
        self.detached_since = None;
        self.attached.send_replace(true);
        self.info.send_modify(|info| info.attached = true);
        Some(AttachedWindow {
            output,
            activity: self.activity.subscribe(),
            released,
            input: input_tx,
        })
    }

    /// The window left on its own.
    fn detach(&mut self) {
        if self.release_window().is_some() {
            self.logs.redoor("The editor window detached");
            self.detached_since = Some(Instant::now());
            self.attached.send_replace(false);
            self.info.send_modify(|info| info.attached = false);
        }
    }

    /// Lets go of the window and makes the server forget what it had open.
    fn release_window(&mut self) -> Option<Window> {
        let window = self.window.take()?;
        self.window_backlog.clear();
        self.diagnostics.clear();
        self.server_backlog.extend(self.proxy.detach());
        Some(window)
    }

    /// Hands the oldest waiting message to the stdin writer. Without a permit the server no
    /// longer reads; its exit or the end of its output follows.
    fn send_to_server(&mut self, permit: Option<mpsc::OwnedPermit<Bytes>>) {
        match (permit, self.server_backlog.pop_front()) {
            (Some(permit), Some(message)) => {
                permit.send(message);
            }
            _ => {
                self.to_server = None;
                self.server_backlog.clear();
            }
        }
    }

    /// Hands the oldest waiting piece to the window's queue.
    fn send_to_window(&mut self, permit: Option<mpsc::OwnedPermit<Bytes>>) {
        match (permit, self.window_backlog.next_piece()) {
            (Some(permit), Some(piece)) => {
                permit.send(piece);
            }
            _ => self.detach(),
        }
    }

    /// Passes one message from the window on.
    fn handle_window_message(&mut self, message: Option<Bytes>) {
        let Some(message) = message else {
            return self.detach();
        };
        let Some(step) = self.proxy.window_message(&message) else {
            self.logs
                .redoor("Ignored a message from the editor that is not JSON-RPC");
            return;
        };
        self.server_backlog.extend(step.to_server);
        if let Some(answer) = step.to_window {
            self.queue_for_window(answer, None);
        }
        if step.used {
            self.last_used = Instant::now();
            self.info
                .send_modify(|info| info.last_used_at = UnixTimestampMillis::now());
        }
        if let Some(uri) = step.changed
            && self.pulls_diagnostics()
        {
            self.diagnostics.changed(&uri, self.proxy.documents());
        }
    }

    /// Whether the agent has to ask for diagnostics.
    fn pulls_diagnostics(&self) -> bool {
        self.proxy.pulls_diagnostics()
    }

    /// Handles one item of the server's output, or its end.
    fn handle_server_output(&mut self, output: Option<ServerOutput>) -> Option<Stop> {
        let message = match output {
            Some(ServerOutput::Frame(ServerFrame::Message(message))) => message,
            Some(ServerOutput::Frame(ServerFrame::Oversized(length))) => {
                self.logs.redoor(format!(
                    "Skipped a message of {length} bytes from the server"
                ));
                return None;
            }
            Some(ServerOutput::Broken(message)) => return Some(Stop::failed(message)),
            None => {
                self.from_server = None;
                self.exit_deadline = Some(Instant::now() + EXIT_STATUS_TIMEOUT);
                return None;
            }
        };
        let Some(step) = self.proxy.server_message(&message) else {
            self.logs
                .redoor("Ignored a message from the server that is not JSON-RPC");
            return None;
        };
        self.server_backlog.extend(step.to_server);
        if self.server_backlog.len() > MAX_SERVER_BACKLOG {
            return Some(Stop::failed("Stopped reading its input"));
        }
        if let Some(message) = step.to_window {
            self.queue_for_window(message, step.report);
        }
        step.signal.and_then(|signal| self.handle_signal(signal))
    }

    /// Acts on what the proxy noticed in a server message.
    fn handle_signal(&mut self, signal: ServerSignal) -> Option<Stop> {
        match signal {
            ServerSignal::Initialized { version } => self.initialized(version),
            ServerSignal::InitializeFailed { message } => {
                return Some(Stop::failed(format!(
                    "Refused the initialize request: {message}"
                )));
            }
            ServerSignal::Log(text) => self.logs.push(LanguageServerLogSource::Server, &text),
            ServerSignal::ActivityChanged { problem } => {
                if let Some(problem) = problem {
                    self.logs.push(LanguageServerLogSource::Server, &problem);
                }
                self.activity.update(self.proxy.activity());
                self.publish_activity();
            }
            ServerSignal::RefreshDiagnostics => self.diagnostics.refresh(self.proxy.documents()),
            ServerSignal::Diagnostics {
                query, retry: true, ..
            } => self.diagnostics.retry(query.uri),
            ServerSignal::Diagnostics { query, items, .. } => {
                let documents = self.proxy.documents();
                let json = items.as_deref().map(RawValue::get);
                if self.diagnostics.answered(&query, json, documents)
                    && let Some(items) = items
                {
                    let report = proxy::file_path(&query.uri).map(|path| DiagnosticsReport {
                        path,
                        version: Some(query.version),
                        pulled: true,
                    });
                    self.queue_for_window(proxy::publish_diagnostics(&query, &items), report);
                }
            }
            // Only asked for while the process is being ended.
            ServerSignal::ShutdownAnswered => {}
        }
        None
    }

    /// Shows what the server is busy with in the list and to the window, if that is due.
    fn publish_activity(&mut self) {
        if self.activity.publish_due() {
            let activity = self.activity.published();
            self.info.send_modify(|info| info.activity = activity);
        }
    }

    /// The server is ready for windows.
    fn initialized(&mut self, version: Option<String>) {
        self.initialize_deadline = None;
        self.logs.redoor(match &version {
            Some(version) => format!("Ready: version {version}"),
            None => "Ready".to_string(),
        });
        let root = self.info.borrow().project_root.clone();
        self.info.send_modify(|info| {
            info.status = LanguageServerStatus::Running;
            info.version = version;
        });
        if self.watch_files {
            let (changes, file_changes) = mpsc::channel(1);
            self.file_changes = Some(file_changes);
            self.tasks.spawn(watch_files(
                root.into(),
                self.watch_extensions.clone(),
                self.attached.subscribe(),
                changes,
                self.logs.clone(),
            ));
        }
    }

    /// Tells the server about files changed outside the editor.
    fn files_changed(&mut self, changes: Option<Vec<FileChange>>) {
        let Some(changes) = changes else {
            self.file_changes = None;
            return;
        };
        self.server_backlog.push_back(proxy::notification(
            "workspace/didChangeWatchedFiles",
            Some(&change_params(&changes)),
        ));
    }

    /// Queues one message for the window, or drops it without one. `report` tells what it is
    /// about when it is diagnostics.
    fn queue_for_window(&mut self, message: Bytes, report: Option<DiagnosticsReport>) {
        if self.window.is_some() {
            self.window_backlog.push(message, report);
        }
    }

    /// The process ended by itself.
    fn exited(&mut self, exit: Option<String>) -> Stop {
        self.exit = None;
        Stop::failed(exit.unwrap_or_else(|| "Exited".into()))
    }

    /// Ends the process and everything it started: politely if it still works, then with
    /// signals.
    async fn end_process(&mut self, stop: &Stop) {
        // A server that failed or is still starting may not follow the protocol.
        let polite =
            stop.reason != LanguageServerStopReason::Failed && self.initialize_deadline.is_none();
        if self.exit.is_some() && polite {
            // Nothing that waited matters any more, and it must not delay the shutdown.
            self.server_backlog.clear();
            let shutdown = self.proxy.shutdown();
            self.server_backlog.push_back(shutdown);
            if self.wait_for_end(SHUTDOWN_GRACE, true).await {
                self.server_backlog
                    .push_back(proxy::notification("exit", None));
                self.wait_for_end(EXIT_GRACE, false).await;
            }
        }
        if self.exit.is_some() {
            self.signal(Signal::SIGTERM).await;
            self.wait_for_end(EXIT_GRACE, false).await;
        }
        // Also after a clean exit: helpers outlive their parent.
        self.signal(Signal::SIGKILL).await;
        self.wait_for_end(EXIT_GRACE, false).await;
    }

    /// Signals the server's processes, if it has any.
    async fn signal(&self, signal: Signal) {
        if let Some(tree) = self.tree {
            tree.signal(signal).await;
        }
    }

    /// Waits until the process exited, or with `for_shutdown` until it answered `shutdown`,
    /// which returns true. Keeps its pipes moving meanwhile, so it cannot get stuck writing
    /// to the agent.
    async fn wait_for_end(&mut self, limit: Duration, for_shutdown: bool) -> bool {
        let deadline = Instant::now() + limit;
        while self.exit.is_some() {
            // With everything written, closing stdin ends servers that ignore `exit`.
            if !for_shutdown && self.server_backlog.is_empty() {
                self.to_server = None;
            }
            tokio::select! {
                biased;
                _ = recv_once(&mut self.exit) => self.exit = None,
                () = tokio::time::sleep_until(deadline) => return false,
                permit = reserve(self.to_server.as_ref()), if !self.server_backlog.is_empty() => {
                    self.send_to_server(permit);
                }
                output = recv(self.from_server.as_mut()) => match output {
                    Some(ServerOutput::Frame(ServerFrame::Message(message))) => {
                        let step = self.proxy.server_message(&message);
                        if for_shutdown
                            && matches!(
                                step.and_then(|step| step.signal),
                                Some(ServerSignal::ShutdownAnswered)
                            )
                        {
                            return true;
                        }
                    }
                    Some(_) => {}
                    None => self.from_server = None,
                },
            }
        }
        false
    }

    /// Publishes how the run ended, then tells the window, so whoever hears of it finds the
    /// new status.
    async fn finish(mut self, stop: Stop) {
        let Stop {
            reason,
            mut message,
        } = stop;
        if reason == LanguageServerStopReason::Failed {
            if let Some(stderr) = self.stderr.take() {
                let _ = tokio::time::timeout(STDERR_DRAIN_TIMEOUT, stderr).await;
            }
            let command = self.info.borrow().command.clone();
            message = explain_failure(&command, message, &self.logs.stderr_tail());
        }
        self.logs.redoor(format!("Stopped: {message}"));
        let window = self.window.take();
        self.info.send_modify(|info| {
            info.attached = false;
            info.activity = None;
            info.status = LanguageServerStatus::Stopped {
                reason,
                message: message.clone(),
                at: UnixTimestampMillis::now(),
            };
        });
        log!(
            Level::Info,
            "Language server stopped: id={}, reason={:?}",
            self.info.borrow().id,
            reason
        );
        if let Some(window) = window {
            let _ = window.released.send(LanguageServerEvent::Stopped {
                reason: Some(reason),
                message,
            });
        }
    }
}

/// Adds what the server printed to the message of a failed run, and what to do about the
/// most common cause: rustup installs a `rust-analyzer` that only works once the component
/// is there, which cannot be seen without running it.
fn explain_failure(command: &[String], message: String, stderr: &str) -> String {
    const COMPONENT_HINT: &str = "rustup component add rust-analyzer";
    let mut message = message;
    if !stderr.is_empty() {
        message = format!("{message}: {stderr}");
    }
    let from_rustup = ["rustup", "toolchain"]
        .iter()
        .any(|word| stderr.contains(word));
    let is_rust_analyzer = stderr.contains("rust-analyzer")
        || command
            .first()
            .and_then(|program| std::path::Path::new(program).file_name())
            .is_some_and(|name| name == "rust-analyzer");
    if is_rust_analyzer && from_rustup && !stderr.contains(COMPONENT_HINT) {
        message = format!("{message}\nTo install it, run `{COMPONENT_HINT}` in the project");
    }
    message
}

/// Writes messages to the server's stdin until the session closes it.
async fn write_server(mut stdin: impl AsyncWrite + Unpin, mut messages: mpsc::Receiver<Bytes>) {
    while let Some(message) = messages.recv().await {
        let written = async {
            stdin.write_all(header(message.len()).as_bytes()).await?;
            stdin.write_all(&message).await?;
            stdin.flush().await
        };
        if written.await.is_err() {
            return;
        }
    }
}

/// Reads the server's stdout until it ends or stops being LSP.
async fn read_server(mut stdout: impl AsyncRead + Unpin, output: mpsc::Sender<ServerOutput>) {
    let mut decoder = ServerDecoder::new();
    let mut buffer = vec![0; 64 * 1024];
    while let Ok(count) = stdout.read(&mut buffer).await
        && count > 0
    {
        decoder.push(&buffer[..count]);
        loop {
            let (item, last) = match decoder.next() {
                Ok(None) => break,
                Ok(Some(frame)) => (ServerOutput::Frame(frame), false),
                Err(error) => (ServerOutput::Broken(format!("The program {error}")), true),
            };
            if output.send(item).await.is_err() || last {
                return;
            }
        }
    }
}

/// Receives from a channel that may be absent; never resolves without one.
async fn recv<T>(channel: Option<&mut mpsc::Receiver<T>>) -> Option<T> {
    match channel {
        Some(channel) => channel.recv().await,
        None => std::future::pending().await,
    }
}

/// The time a limit of the user's settings stands for.
fn minutes(limit: NonZeroU32) -> Duration {
    Duration::from_secs(u64::from(limit.get()) * 60)
}

/// Spells a limit in the largest unit that fits evenly, as the settings offer it, so the
/// reason for a stop is recognized there.
fn describe_minutes(limit: NonZeroU32) -> String {
    let (count, unit) = match limit.get() {
        minutes if minutes % (24 * 60) == 0 => (minutes / (24 * 60), "day"),
        minutes if minutes % 60 == 0 => (minutes / 60, "hour"),
        minutes => (minutes, "minute"),
    };
    let plural = if count == 1 { "" } else { "s" };
    format!("{count} {unit}{plural}")
}

/// Waits for a deadline; never resolves without one.
async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// Receives a value sent once; never resolves after it was taken out.
async fn recv_once<T>(channel: &mut Option<oneshot::Receiver<T>>) -> Option<T> {
    match channel {
        Some(channel) => channel.await.ok(),
        None => std::future::pending().await,
    }
}

/// Resolves when the receiver of a channel is gone; never without a channel.
async fn closed<T>(channel: Option<&mpsc::Sender<T>>) {
    match channel {
        Some(channel) => channel.closed().await,
        None => std::future::pending().await,
    }
}

/// Waits for room in a channel that may be absent; `None` when its receiver is gone.
async fn reserve<T: Send>(channel: Option<&mpsc::Sender<T>>) -> Option<mpsc::OwnedPermit<T>> {
    match channel {
        Some(channel) => channel.clone().reserve_owned().await.ok(),
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::language_server::framing::{LineDecoder, to_line};
    use redoor_protocol::ids::LanguageServerId;
    use serde_json::{Value, json};
    use tokio::io::{DuplexStream, ReadHalf, WriteHalf};

    /// The default limits, which hold for requests that do not name any.
    const IDLE_LIMIT: Duration = Duration::from_secs(60 * 60);
    const DETACHED_LIMIT: Duration = Duration::from_secs(10 * 60);

    /// The test's end of a language server: it reads what the agent sends and writes what it
    /// likes, over in-memory pipes.
    struct Peer {
        input: ReadHalf<DuplexStream>,
        decoder: ServerDecoder,
        output: Option<WriteHalf<DuplexStream>>,
        stderr: Option<WriteHalf<DuplexStream>>,
        exit: Option<oneshot::Sender<String>>,
    }

    impl Peer {
        /// Next message the agent sent.
        async fn receive(&mut self) -> Value {
            loop {
                if let Some(ServerFrame::Message(message)) = self.decoder.next().unwrap() {
                    return serde_json::from_slice(&message).unwrap();
                }
                let mut buffer = [0; 1024];
                let count = self.input.read(&mut buffer).await.unwrap();
                assert!(count > 0, "the agent closed the server's stdin");
                self.decoder.push(&buffer[..count]);
            }
        }

        /// Next message of the given method, which must be the very next one.
        async fn expect(&mut self, method: &str) -> Value {
            let message = self.receive().await;
            assert_eq!(message["method"], method, "{message}");
            message
        }

        /// Writes one message.
        async fn send(&mut self, message: Value) {
            let message = message.to_string();
            let output = self.output.as_mut().expect("stdout is open");
            output
                .write_all(header(message.len()).as_bytes())
                .await
                .unwrap();
            output.write_all(message.as_bytes()).await.unwrap();
        }

        /// Completes the handshake with custom capabilities.
        async fn initialize_with(&mut self, capabilities: Value) {
            let id = self.expect("initialize").await["id"].clone();
            self.send(json!({"id": id, "result": {"capabilities": capabilities}}))
                .await;
            self.expect("initialized").await;
        }

        /// Completes the handshake.
        async fn initialize(&mut self) {
            self.initialize_with(json!({"x": 1})).await;
        }

        /// Ends the process.
        fn exit(&mut self, message: &str) {
            self.output = None;
            self.stderr = None;
            if let Some(exit) = self.exit.take() {
                let _ = exit.send(message.to_string());
            }
        }

        /// Answers the shutdown handshake as a well-behaved server and exits.
        async fn shut_down(&mut self) {
            let id = self.expect("shutdown").await["id"].clone();
            self.send(json!({"id": id, "result": null})).await;
            self.expect("exit").await;
            self.exit("Exited with code 0");
        }
    }

    /// Starts a session with the default limits whose server is the returned peer.
    fn start() -> (ServerHandle, Peer) {
        start_with(LanguageServerTimeouts::default())
    }

    /// Starts a session with the given limits whose server is the returned peer.
    fn start_with(timeouts: LanguageServerTimeouts) -> (ServerHandle, Peer) {
        let (stdin, input) = tokio::io::duplex(1024);
        let (stdout, output) = tokio::io::duplex(1024);
        let (stderr, stderr_output) = tokio::io::duplex(1024);
        let (exit_tx, exit) = oneshot::channel();
        let now = UnixTimestampMillis::now();
        let info = LanguageServerInfo {
            id: LanguageServerId::new(),
            config_id: "test".into(),
            name: "Test".into(),
            config_path: None,
            project_root: "/nonexistent".into(),
            command: vec!["server".into()],
            version: None,
            status: LanguageServerStatus::Starting,
            started_at: now,
            last_used_at: now,
            attached: false,
            activity: None,
            usage: None,
            timeouts,
        };
        let io = ServerIo {
            stdin: Box::new(stdin),
            stdout: Box::new(stdout),
            stderr: Box::new(stderr),
            exit,
            tree: None,
        };
        let peer = Peer {
            input: tokio::io::split(input).0,
            decoder: ServerDecoder::new(),
            output: Some(tokio::io::split(output).1),
            stderr: Some(tokio::io::split(stderr_output).1),
            exit: Some(exit_tx),
        };
        let config = SessionConfig {
            settings: Value::Null,
            settings_sections: vec![],
            watch_files: false,
            watch_extensions: HashSet::new(),
        };
        let handle = spawn_session(info, config, io, ServerLogs::default());
        (handle, peer)
    }

    /// A request of a page that was not attached before.
    fn from_new_page(take_over: bool) -> AttachRequest {
        AttachRequest {
            window: uuid::Uuid::new_v4(),
            take_over,
        }
    }

    /// Attaches a window that must be accepted.
    async fn attach(server: &ServerHandle, take_over: bool) -> AttachedWindow {
        server
            .attach(from_new_page(take_over))
            .await
            .unwrap_or_else(|error| panic!("attach failed: {error:?}"))
    }

    /// Sends one message from a window.
    async fn send(window: &AttachedWindow, message: Value) {
        window.input.send(message.to_string().into()).await.unwrap();
    }

    /// Next message a window gets.
    async fn receive(window: &mut AttachedWindow) -> Value {
        let mut decoder = LineDecoder::new();
        loop {
            decoder.push(&window.output.recv().await.expect("the window is attached"));
            if let Some(line) = decoder.next().unwrap() {
                return serde_json::from_slice(&line).unwrap();
            }
        }
    }

    /// A notification that opens a document.
    fn did_open(uri: &str) -> Value {
        json!({"method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "version": 1, "text": ""}}})
    }

    /// Waits until the run is over and returns why.
    async fn stopped(server: &ServerHandle) -> (LanguageServerStopReason, String) {
        let mut info = server.watch_info();
        let info = info
            .wait_for(|info| matches!(info.status, LanguageServerStatus::Stopped { .. }))
            .await
            .unwrap();
        match &info.status {
            LanguageServerStatus::Stopped {
                reason, message, ..
            } => (*reason, message.clone()),
            status => panic!("unexpected status {status:?}"),
        }
    }

    /// The whole life: attach while starting, handshake, traffic, takeover, stop.
    #[tokio::test(start_paused = true)]
    async fn serves_a_window_through_a_takeover_and_stop() {
        let (server, mut peer) = start();
        let mut first = attach(&server, false).await;
        send(
            &first,
            json!({"id": 1, "method": "initialize", "params": {}}),
        )
        .await;
        peer.initialize().await;
        // The early window gets the server's own result once it exists.
        assert_eq!(receive(&mut first).await["result"]["capabilities"]["x"], 1);
        send(&first, json!({"method": "initialized", "params": {}})).await;
        send(&first, did_open("file:///a.rs")).await;
        // The window's `initialized` is not repeated to the server.
        peer.expect("textDocument/didOpen").await;

        // A second window must not steal the server by accident.
        assert_eq!(
            server.attach(from_new_page(false)).await.err(),
            Some(AttachRefused::InUse)
        );
        let mut second = attach(&server, true).await;
        // The first window learns why it was cut off, so it does not attach again.
        assert_eq!(
            (&mut first.released).await.unwrap(),
            LanguageServerEvent::TakenOver
        );
        // Its unsaved text must not stay in the server.
        assert_eq!(
            peer.expect("textDocument/didClose").await["params"]["textDocument"]["uri"],
            "file:///a.rs"
        );
        drop(first);
        send(&second, json!({"id": 1, "method": "textDocument/hover"})).await;
        let id = peer.expect("textDocument/hover").await["id"].clone();
        peer.send(json!({"id": id, "result": "here"})).await;
        assert_eq!(receive(&mut second).await["result"], "here");
        // The old window going away does not detach the new one.
        assert!(server.info().attached);

        let stopping = server.clone();
        let stop = tokio::spawn(async move { stopping.stop().await });
        peer.shut_down().await;
        stop.await.unwrap();
        assert_eq!(
            stopped(&server).await.0,
            LanguageServerStopReason::Requested
        );
        // The window is told, so it offers to start again instead of reconnecting.
        assert!(matches!(
            second.released.await.unwrap(),
            LanguageServerEvent::Stopped { .. }
        ));
        assert_eq!(
            server.attach(from_new_page(false)).await.err(),
            Some(AttachRefused::Stopped)
        );
    }

    /// A page that reconnects gets past its own dead attachment without disturbing anyone.
    #[tokio::test(start_paused = true)]
    async fn reconnecting_page_replaces_its_own_attachment() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let page = from_new_page(false);
        let old = server.attach(page).await.unwrap();
        send(&old, did_open("file:///a.rs")).await;
        peer.expect("textDocument/didOpen").await;

        let new = server.attach(page).await.expect("it is the same page");
        // No event: the page would show that another window took over.
        assert!(old.released.await.is_err());
        // The page opens its documents again, so the old ones must not stay open.
        peer.expect("textDocument/didClose").await;
        // Another page still has to ask.
        assert_eq!(
            server.attach(from_new_page(false)).await.err(),
            Some(AttachRefused::InUse)
        );
        drop(new);
        // An attachment that just ended is not in use, however soon the next one asks.
        assert!(server.attach(from_new_page(false)).await.is_ok());
    }

    /// While a run ends by itself it is marked, so a start does not hand it out.
    #[tokio::test(start_paused = true)]
    async fn run_that_ends_by_itself_is_marked_as_stopping() {
        let (server, mut peer) = start();
        peer.initialize().await;
        assert!(!server.is_stopping());
        // The detach limit asks the server to shut down, which it does not answer yet.
        peer.expect("shutdown").await;
        // The listed status still says that the process runs, which it does.
        assert!(server.is_stopping() && !server.is_stopped());
    }

    /// A server nobody attaches to again is stopped after its detach limit.
    #[tokio::test(start_paused = true)]
    async fn stops_ten_minutes_after_the_window_left() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let window = attach(&server, false).await;
        tokio::time::sleep(DETACHED_LIMIT * 2).await;
        // An attached window keeps the server however long it only looks.
        assert!(!server.is_stopped());
        let left = Instant::now();
        drop(window);
        peer.shut_down().await;
        assert_eq!(stopped(&server).await.0, LanguageServerStopReason::Detached);
        // A reload within the limit would have found the server again.
        assert!(left.elapsed() >= DETACHED_LIMIT);
        assert!(left.elapsed() < DETACHED_LIMIT + SHUTDOWN_GRACE);
    }

    /// Use postpones the idle stop; messages that are no use do not.
    #[tokio::test(start_paused = true)]
    async fn stops_an_attached_server_an_hour_after_its_last_use() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let window = attach(&server, false).await;
        tokio::time::sleep(IDLE_LIMIT - Duration::from_secs(1)).await;
        send(&window, did_open("file:///a.rs")).await;
        peer.expect("textDocument/didOpen").await;
        let used = Instant::now();
        tokio::time::sleep(IDLE_LIMIT / 2).await;
        // Without the use above the hour would long be over.
        assert!(!server.is_stopped());
        send(
            &window,
            json!({"method": "textDocument/didClose",
                "params": {"textDocument": {"uri": "file:///a.rs"}}}),
        )
        .await;
        peer.expect("textDocument/didClose").await;
        peer.send(json!({"method": "$/progress", "params": {}}))
            .await;
        peer.shut_down().await;
        assert_eq!(stopped(&server).await.0, LanguageServerStopReason::Idle);
        // Closing a document and the server's own output did not count.
        assert!(used.elapsed() >= IDLE_LIMIT);
        assert!(used.elapsed() < IDLE_LIMIT + SHUTDOWN_GRACE);
    }

    /// The user's limits replace the defaults, and the stop names them.
    #[tokio::test(start_paused = true)]
    async fn stops_after_the_configured_limits() {
        let timeouts = LanguageServerTimeouts {
            idle_minutes: NonZeroU32::new(120),
            detached_minutes: NonZeroU32::new(1),
        };
        let (server, mut peer) = start_with(timeouts);
        let started = Instant::now();
        peer.initialize().await;
        peer.shut_down().await;
        let (reason, message) = stopped(&server).await;
        assert_eq!(reason, LanguageServerStopReason::Detached);
        assert!(message.ends_with("for 1 minute"), "{message}");
        // The default would have kept it for ten minutes.
        assert!(started.elapsed() < DETACHED_LIMIT);

        let (server, mut peer) = start_with(timeouts);
        let started = Instant::now();
        peer.initialize().await;
        let _window = attach(&server, false).await;
        peer.shut_down().await;
        let (reason, message) = stopped(&server).await;
        assert_eq!(reason, LanguageServerStopReason::Idle);
        assert!(message.ends_with("for 2 hours"), "{message}");
        // The default would have ended it after an hour.
        assert!(started.elapsed() >= IDLE_LIMIT * 2);
    }

    /// Without limits a server stays until someone stops it, and each limit is off on its own.
    #[tokio::test(start_paused = true)]
    async fn limits_can_be_turned_off() {
        let (server, mut peer) = start_with(LanguageServerTimeouts {
            idle_minutes: None,
            detached_minutes: None,
        });
        peer.initialize().await;
        tokio::time::sleep(IDLE_LIMIT * 24 * 30).await;
        // Neither the missing window nor the missing use ended it.
        assert!(!server.is_stopping());

        let (server, mut peer) = start_with(LanguageServerTimeouts {
            detached_minutes: None,
            ..Default::default()
        });
        peer.initialize().await;
        peer.shut_down().await;
        // The idle limit also holds for a server that no window is attached to.
        assert_eq!(stopped(&server).await.0, LanguageServerStopReason::Idle);
    }

    /// A program that never speaks LSP does not stay `starting` forever.
    #[tokio::test(start_paused = true)]
    async fn silent_server_fails_after_the_initialize_timeout() {
        let (server, _peer) = start();
        let (reason, message) = stopped(&server).await;
        assert_eq!(reason, LanguageServerStopReason::Failed);
        assert!(message.contains("initialize"), "{message}");
    }

    /// A crash reports the exit status and what the program said last.
    #[tokio::test(start_paused = true)]
    async fn crash_quotes_stderr_and_hints_at_the_rustup_component() {
        let (server, mut peer) = start();
        peer.stderr
            .as_mut()
            .unwrap()
            .write_all(b"error: Unknown binary 'rust-analyzer' in official toolchain '1.0'\n")
            .await
            .unwrap();
        peer.exit("Exited with code 1");
        let (reason, message) = stopped(&server).await;
        assert_eq!(reason, LanguageServerStopReason::Failed);
        // Both the status and the program's explanation help the user.
        assert!(message.starts_with("Exited with code 1: error: Unknown binary"));
        // rustup's message alone does not say how to fix it.
        assert!(message.contains("rustup component add rust-analyzer"));
    }

    /// Text on stdout, such as help output, fails at once instead of timing out.
    #[tokio::test(start_paused = true)]
    async fn output_that_is_not_lsp_fails_the_run() {
        let (server, mut peer) = start();
        let started = Instant::now();
        peer.output
            .as_mut()
            .unwrap()
            .write_all(b"Usage: server\r\n\r\n")
            .await
            .unwrap();
        assert_eq!(stopped(&server).await.0, LanguageServerStopReason::Failed);
        assert!(started.elapsed() < INITIALIZE_TIMEOUT);
    }

    /// A window that reads nothing holds the server's output back, but not control.
    #[tokio::test(start_paused = true)]
    async fn stalled_window_does_not_block_a_takeover() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let stalled = attach(&server, false).await;
        let flood = tokio::spawn(async move {
            for index in 0..100 {
                let text = "x".repeat(100_000);
                peer.send(json!({"method": "note", "params": [index, text]}))
                    .await;
            }
            peer
        });
        // Every timer-free task runs before the paused clock moves, so the queue is full now.
        tokio::time::sleep(Duration::from_secs(1)).await;
        // Memory stays bounded by not reading on.
        assert!(!flood.is_finished());

        let mut next = attach(&server, true).await;
        assert_eq!(
            stalled.released.await.unwrap(),
            LanguageServerEvent::TakenOver
        );
        // The new window gets whole messages, not the rest of a cut one.
        assert_eq!(receive(&mut next).await["method"], "note");
        drop(next);
        // Without a window output is dropped, so the server never waits for nobody.
        flood.await.unwrap();
    }

    /// Diagnostics of a slow window's file are replaced while they wait, and nothing else
    /// changes: the stream stays readable and other messages keep their order.
    #[tokio::test(start_paused = true)]
    async fn waiting_diagnostics_are_replaced_by_newer_ones() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let mut window = attach(&server, false).await;
        let uri = "file:///project/a.rs";
        send(&window, did_open(uri)).await;
        peer.expect("textDocument/didOpen").await;
        let publish = |version: i64, text: String| {
            json!({"method": "textDocument/publishDiagnostics",
                "params": {"uri": uri, "version": version, "diagnostics": [text]}})
        };
        // More pieces than the window's queue holds, so this one is sent only partly.
        let large = "x".repeat((WINDOW_QUEUE + 2) * MAX_TRANSFER_FRAME_PAYLOAD_BYTES);
        let note = |index: i64| json!({"method": "note", "params": index});
        let messages = [
            publish(1, large.clone()),
            note(1),
            publish(2, "outdated".into()),
            note(2),
            publish(4, "newest".into()),
            publish(3, "late".into()),
            note(3),
        ];
        for message in messages {
            peer.send(message).await;
        }
        peer.send(json!({"id": 9, "method": "workspace/workspaceFolders"}))
            .await;
        // The answer proves that the agent has handled everything sent before.
        assert_eq!(peer.receive().await["id"], 9);

        let mut decoder = LineDecoder::new();
        let mut received = Vec::new();
        while received.len() < 5 {
            decoder.push(&window.output.recv().await.expect("the window is attached"));
            while let Some(line) = decoder.next().unwrap() {
                received.push(serde_json::from_slice::<Value>(&line).unwrap()["params"].clone());
            }
        }
        // The partly sent report arrives whole, only the waiting one gave way, and the late
        // one, which the window would refuse, is not sent.
        assert_eq!(
            received,
            [
                publish(1, large)["params"].clone(),
                json!(1),
                json!(2),
                publish(4, "newest".into())["params"].clone(),
                json!(3),
            ]
        );
    }

    /// What the server pushed and what the agent asked for wait beside each other.
    #[test]
    fn waiting_pushed_and_pulled_diagnostics_are_kept_apart() {
        let mut backlog = WindowBacklog::default();
        for (text, version, pulled) in [
            ("pushed 1", 1, false),
            ("pulled 1", 1, true),
            ("pushed 2", 2, false),
            ("pulled 2", 2, true),
        ] {
            let report = DiagnosticsReport {
                path: "/a".into(),
                version: Some(version),
                pulled,
            };
            backlog.push(Bytes::from(text), Some(report));
        }
        let pieces: Vec<_> = std::iter::from_fn(|| backlog.next_piece()).collect();
        // The window shows both kinds together, so the latest of each has to arrive.
        assert_eq!(pieces, ["pushed 2", "pulled 2"]);
    }

    /// Diagnostics that tsc only answers on request reach the window as pushed ones.
    #[tokio::test(start_paused = true)]
    async fn typescript_diagnostics_are_pulled_and_published() {
        let (server, mut peer) = start();
        peer.initialize_with(json!({"diagnosticProvider": {"interFileDependencies": true}}))
            .await;
        let mut window = attach(&server, false).await;
        // A document outside the project, as definitions into dependencies open them.
        let uri = "file:///elsewhere/lib.d.ts";
        send(&window, did_open(uri)).await;
        peer.expect("textDocument/didOpen").await;
        let request = peer.expect("textDocument/diagnostic").await;
        assert_eq!(request["params"]["textDocument"]["uri"], uri);
        peer.send(json!({"id": request["id"], "result": {"kind": "full", "items": [1]}}))
            .await;
        let published = receive(&mut window).await;
        assert_eq!(published["method"], "textDocument/publishDiagnostics");
        assert_eq!(
            published["params"],
            json!({"uri": uri, "version": 1, "pulled": true, "diagnostics": [1]})
        );
        // Files changed on disk, so the server asks its client to ask again.
        peer.send(json!({"id": 9, "method": "workspace/diagnostic/refresh"}))
            .await;
        assert_eq!(peer.receive().await["id"], 9);
        peer.expect("textDocument/diagnostic").await;
        drop(window);
        // The question nobody waits for is canceled and the document closed.
        peer.expect("$/cancelRequest").await;
        peer.expect("textDocument/didClose").await;
    }

    /// Work is followed without a window, shown to one that attaches later and cleared when
    /// the server stops.
    #[tokio::test(start_paused = true)]
    async fn activity_is_kept_while_detached_and_cleared_on_stop() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let window = attach(&server, false).await;
        drop(window);
        let progress =
            |value: Value| json!({"method": "$/progress", "params": {"token": 1, "value": value}});
        peer.send(progress(json!({"kind": "begin", "title": "Indexing"})))
            .await;
        peer.send(progress(json!({"kind": "report", "percentage": 7})))
            .await;
        let mut info = server.watch_info();
        info.wait_for(|info| {
            info.activity
                .as_ref()
                .is_some_and(|activity| activity.percentage == Some(7))
        })
        .await
        .unwrap();
        let window = attach(&server, false).await;
        // A page opened during the work must not claim that the server is ready.
        assert_eq!(
            window.activity.borrow().as_ref().map(|a| a.title.clone()),
            Some("Indexing".to_string())
        );
        peer.exit("Exited with code 1");
        stopped(&server).await;
        // A stopped server works on nothing.
        assert_eq!(server.info().activity, None);
    }

    /// Messages above one stream frame arrive whole.
    #[tokio::test(start_paused = true)]
    async fn large_messages_are_split_for_the_window() {
        let (server, mut peer) = start();
        peer.initialize().await;
        let mut window = attach(&server, false).await;
        let message = json!({"method": "big", "params": "y".repeat(300_000)});
        let expected = to_line(message.to_string().as_bytes());
        let sender = tokio::spawn(async move {
            peer.send(message).await;
            // Kept open, because the server exiting would end the attachment.
            peer
        });
        let mut received = Vec::new();
        while received.len() < expected.len() {
            let piece = window.output.recv().await.unwrap();
            // Larger pieces would hold up control frames on the shared connection.
            assert!(piece.len() <= MAX_TRANSFER_FRAME_PAYLOAD_BYTES);
            received.extend_from_slice(&piece);
        }
        assert_eq!(received, expected);
        sender.await.unwrap();
    }
}
