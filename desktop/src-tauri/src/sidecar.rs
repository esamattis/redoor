//! Runs the Redoor server as a child process and keeps it running.
//!
//! One task owns the process, so starting, signing in, restarting and stopping cannot overlap.
//! The rest of the app talks to it through [`Sidecar`].

use std::{
    collections::VecDeque,
    ffi::OsString,
    io,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use nix::{
    sys::signal::{Signal, killpg},
    unistd::Pid,
};
use tauri::Url;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{mpsc, oneshot, watch},
    time::{sleep, timeout},
};

use crate::{
    log::log,
    protocol::{LoginRequest, ServerCommand, ServerMessage},
    restart::{AfterExit, RestartPolicy},
};

/// A cold start on a slow disk takes seconds; longer means it hangs.
const START_LIMIT: Duration = Duration::from_secs(60);

/// Covers a sign-in that has to wait for a restarting server.
const LOGIN_LIMIT: Duration = Duration::from_secs(75);

/// The server gives each device 10 seconds to stop, so this is the time it may need.
const STOP_LIMIT: Duration = Duration::from_secs(15);

/// Processes that outlive the server can hold its stderr open, so the rest is not awaited longer.
const STDERR_LIMIT: Duration = Duration::from_millis(500);

/// End of stderr kept for the error page.
const STDERR_BYTES: usize = 8 * 1024;

/// Why the server does not run, for the error page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    /// One sentence about what happened.
    pub message: String,
    /// What the server last wrote to stderr, which usually names the reason.
    pub details: String,
}

/// Where the sidecar is in its life.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum State {
    /// Being started, for the first time or again. Then with the origin the open pages came
    /// from, which is still the app's own although nothing answers there.
    Starting(Option<Url>),
    /// Accepting connections at this origin.
    Ready(Url),
    /// Ended, and not started again before [`Sidecar::retry`].
    Failed(Failure),
    /// Stopped for good, because the app quits.
    Stopped,
}

/// Requests to the task that owns the process.
enum Request {
    /// Ask the server for a sign-in URL. Dropping the sender tells that it was lost.
    Login(LoginRequest, oneshot::Sender<Url>),
    /// Start again after a failure.
    Retry,
    /// Stop for good and confirm.
    Shutdown(oneshot::Sender<()>),
}

/// Program the sidecar task starts.
pub struct Launch {
    /// The renamed `redoor` binary.
    pub program: PathBuf,
    /// Arguments of every start.
    pub arguments: Vec<OsString>,
    /// Complete environment; nothing else is inherited.
    pub environment: Vec<(OsString, OsString)>,
}

/// Handle to the running server.
#[derive(Clone)]
pub struct Sidecar {
    /// Ends when the task ended, which only happens after a shutdown.
    requests: mpsc::UnboundedSender<Request>,
    /// Latest state, also for those who start watching later.
    state: watch::Receiver<State>,
}

impl Sidecar {
    /// Starts the server and the task that looks after it.
    pub fn start(launch: Launch) -> Self {
        let (requests, receiver) = mpsc::unbounded_channel();
        let (state_sender, state) = watch::channel(State::Starting(None));
        let supervisor = Supervisor {
            launch,
            requests: receiver,
            state: state_sender,
            last_origin: None,
            restarts: RestartPolicy::default(),
        };
        tauri::async_runtime::spawn(supervisor.run());
        Self { requests, state }
    }

    /// Follows the state; intermediate states can be skipped.
    pub fn watch(&self) -> watch::Receiver<State> {
        self.state.clone()
    }

    /// Origin of the running server.
    pub fn origin(&self) -> Option<Url> {
        match &*self.state.borrow() {
            State::Ready(origin) => Some(origin.clone()),
            _ => None,
        }
    }

    /// Origin the open pages belong to and whether the server answers there now.
    pub fn page_origin(&self) -> Option<(Url, bool)> {
        match &*self.state.borrow() {
            State::Ready(origin) => Some((origin.clone(), true)),
            State::Starting(origin) => origin.clone().map(|origin| (origin, false)),
            State::Failed(_) | State::Stopped => None,
        }
    }

    /// Gets a one-time sign-in URL, waiting for the server when it is being restarted.
    pub async fn login(&self, request: &LoginRequest) -> Result<Url, String> {
        timeout(LOGIN_LIMIT, self.login_when_ready(request))
            .await
            .unwrap_or_else(|_| Err("The server did not answer the sign-in request.".into()))
    }

    /// Repeats the request when the server ended before answering it.
    async fn login_when_ready(&self, request: &LoginRequest) -> Result<Url, String> {
        let mut state = self.state.clone();
        loop {
            let ready = state
                .wait_for(|state| !matches!(state, State::Starting(_)))
                .await
                .is_ok_and(|state| matches!(&*state, State::Ready(_)));
            let (sender, answer) = oneshot::channel();
            if !ready
                || self
                    .requests
                    .send(Request::Login(request.clone(), sender))
                    .is_err()
            {
                return Err("The server is not running.".into());
            }
            if let Ok(url) = answer.await {
                return Ok(url);
            }
        }
    }

    /// Starts the server again after [`State::Failed`]; does nothing otherwise.
    pub fn retry(&self) {
        let _ = self.requests.send(Request::Retry);
    }

    /// Stops the server with all its terminals and agents. Returns when it is gone, also when
    /// it already was.
    pub async fn shutdown(&self) {
        let (sender, done) = oneshot::channel();
        if self.requests.send(Request::Shutdown(sender)).is_ok() {
            let _ = done.await;
        }
    }
}

/// How one process of the server ended.
enum ProcessEnd {
    /// On request; the sender wants to know.
    Shutdown(oneshot::Sender<()>),
    /// By itself, with the exit code if there is one.
    Exited(Option<i32>, Failure),
}

/// The task behind [`Sidecar`].
struct Supervisor {
    /// What to run.
    launch: Launch,
    /// Requests from all handles.
    requests: mpsc::UnboundedReceiver<Request>,
    /// Published for the windows and waiting sign-ins.
    state: watch::Sender<State>,
    /// Where the previous or current process listens.
    last_origin: Option<Url>,
    /// Decides about the next start.
    restarts: RestartPolicy,
}

impl Supervisor {
    /// Starts processes until a shutdown.
    async fn run(mut self) {
        let done = loop {
            let (code, failure) = match self.run_process().await {
                ProcessEnd::Shutdown(done) => break done,
                ProcessEnd::Exited(code, failure) => (code, failure),
            };
            let shutdown = match self.restarts.after_exit(code, Instant::now()) {
                AfterExit::Restart(delay) => {
                    log!("{} Starting it again.", failure.message);
                    self.shutdown_within(delay).await
                }
                AfterExit::GiveUp => {
                    log!("{}", failure.message);
                    self.state.send_replace(State::Failed(failure));
                    self.wait_for_retry().await
                }
            };
            if let Some(done) = shutdown {
                break done;
            }
            self.state
                .send_replace(State::Starting(self.last_origin.clone()));
        };
        self.state.send_replace(State::Stopped);
        let _ = done.send(());
    }

    /// Waits before the next start, answering a shutdown that arrives meanwhile.
    async fn shutdown_within(&mut self, delay: Duration) -> Option<oneshot::Sender<()>> {
        timeout(delay, async {
            loop {
                if let Request::Shutdown(done) = self.next_request().await {
                    return done;
                }
            }
        })
        .await
        .ok()
    }

    /// Waits for the user after a failure. `Some` means quitting instead of trying again.
    async fn wait_for_retry(&mut self) -> Option<oneshot::Sender<()>> {
        loop {
            match self.next_request().await {
                Request::Shutdown(done) => return Some(done),
                Request::Retry => {
                    self.restarts = RestartPolicy::default();
                    return None;
                }
                Request::Login(..) => {}
            }
        }
    }

    /// Receives a request; when no handle is left the app is ending, which is a shutdown.
    async fn next_request(&mut self) -> Request {
        match self.requests.recv().await {
            Some(request) => request,
            None => Request::Shutdown(oneshot::channel().0),
        }
    }

    /// Runs the server once, from start to exit.
    async fn run_process(&mut self) -> ProcessEnd {
        let mut process = match Process::spawn(&self.launch) {
            Ok(process) => process,
            Err(error) => {
                let message = format!(
                    "The server program {} could not be started: {error}.",
                    self.launch.program.display()
                );
                return ProcessEnd::Exited(
                    None,
                    Failure {
                        message,
                        details: String::new(),
                    },
                );
            }
        };
        let start_limit = sleep(START_LIMIT);
        tokio::pin!(start_limit);
        let mut ready = false;
        let status = loop {
            tokio::select! {
                Some(message) = process.messages.recv() => {
                    if let Some(origin) = process.handle(message) {
                        ready = true;
                        self.restarts.ready();
                        self.last_origin = Some(origin.clone());
                        self.state.send_replace(State::Ready(origin));
                    }
                }
                request = self.next_request() => match request {
                    Request::Login(login, answer) => process.login(&login, answer).await,
                    Request::Retry => {}
                    Request::Shutdown(done) => {
                        process.stop().await;
                        return ProcessEnd::Shutdown(done);
                    }
                },
                status = process.child.wait() => break status,
                () = &mut start_limit, if !ready => {
                    process.kill().await;
                    return ProcessEnd::Exited(None, process.failure(format!(
                        "The server did not start within {} seconds.",
                        START_LIMIT.as_secs(),
                    )).await);
                }
            }
        };
        // Published before the unanswered sign-ins are dropped, so they wait for the next start.
        self.state
            .send_replace(State::Starting(self.last_origin.clone()));
        let code = status.as_ref().ok().and_then(ExitStatus::code);
        let message = match status {
            Ok(status) if ready => format!("The server ended unexpectedly ({status})."),
            Ok(status) => format!("The server could not start ({status})."),
            Err(error) => format!("The server was lost: {error}."),
        };
        ProcessEnd::Exited(code, process.failure(message).await)
    }
}

/// One running server process with its pipes.
struct Process {
    /// Leader of its own process group.
    child: Child,
    /// Held for the whole run: the server stops when this closes, which also covers a crash of
    /// the shell. The descriptor is close-on-exec, so no other child keeps it open.
    stdin: Option<ChildStdin>,
    /// Messages parsed by the reader task; closed at the end of stdout.
    messages: mpsc::UnboundedReceiver<ServerMessage>,
    /// Sign-ins in the order the server answers them.
    logins: VecDeque<oneshot::Sender<Url>>,
    /// Last output for the error page.
    stderr: StderrTail,
    /// Ends when stderr closes.
    stderr_reader: tauri::async_runtime::JoinHandle<()>,
}

impl Process {
    /// Starts the program and the tasks that read its output.
    fn spawn(launch: &Launch) -> io::Result<Self> {
        let mut child = Command::new(&launch.program)
            .args(&launch.arguments)
            .env_clear()
            .envs(launch.environment.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Ctrl+C in a terminal must reach only the shell, which then stops the server properly.
            .process_group(0)
            .spawn()?;
        let missing = || io::Error::other("a pipe is missing");
        let stdout = child.stdout.take().ok_or_else(missing)?;
        let stderr = child.stderr.take().ok_or_else(missing)?;
        let (sender, messages) = mpsc::unbounded_channel();
        tauri::async_runtime::spawn(read_messages(stdout, sender));
        let tail = StderrTail::default();
        Ok(Self {
            stdin: child.stdin.take(),
            child,
            messages,
            logins: VecDeque::new(),
            stderr_reader: tauri::async_runtime::spawn(tail.clone().follow(stderr)),
            stderr: tail,
        })
    }

    /// Answers the oldest sign-in, or returns the origin when the server got ready.
    fn handle(&mut self, message: ServerMessage) -> Option<Url> {
        match message {
            ServerMessage::Ready { url } => Some(url),
            ServerMessage::Login { url } => {
                if let Some(answer) = self.logins.pop_front() {
                    let _ = answer.send(url);
                }
                None
            }
        }
    }

    /// Forwards a sign-in. A failed write means the server is ending, which drops the request.
    async fn login(&mut self, login: &LoginRequest, answer: oneshot::Sender<Url>) {
        let command = ServerCommand::Login {
            redirect: login.redirect.as_deref(),
            fresh: login.fresh,
        };
        self.logins.push_back(answer);
        if let Err(error) = self.send(&command).await {
            log!("The sign-in request was not sent: {error}");
            self.logins.pop_back();
        }
    }

    /// Writes one command to the server.
    async fn send(&mut self, command: &ServerCommand<'_>) -> io::Result<()> {
        let stdin = self.stdin.as_mut().ok_or(io::ErrorKind::BrokenPipe)?;
        stdin.write_all(command.to_line().as_bytes()).await?;
        stdin.flush().await
    }

    /// Asks the server to stop everything and kills it when that takes too long.
    async fn stop(&mut self) {
        if let Err(error) = self.send(&ServerCommand::Shutdown).await {
            log!("The shutdown request was not sent: {error}");
        }
        // End of input means the same, in case the server missed the message.
        self.stdin = None;
        if timeout(STOP_LIMIT, self.child.wait()).await.is_err() {
            log!("The server did not stop in time and is killed.");
            self.kill().await;
        }
    }

    /// Kills the server and the helpers it runs in its process group.
    async fn kill(&mut self) {
        let group = self.child.id().and_then(|id| i32::try_from(id).ok());
        if let Some(group) = group
            && let Err(error) = killpg(Pid::from_raw(group), Signal::SIGKILL)
        {
            log!("The server's process group was not killed: {error}");
        }
        let _ = self.child.wait().await;
    }

    /// Describes the end of the process with what it last wrote to stderr.
    async fn failure(&mut self, message: String) -> Failure {
        let _ = timeout(STDERR_LIMIT, &mut self.stderr_reader).await;
        Failure {
            message,
            details: self.stderr.text(),
        }
    }
}

/// Parses stdout in a task of its own, because reading a line must not be cancelled halfway.
async fn read_messages(
    stdout: impl AsyncRead + Unpin,
    messages: mpsc::UnboundedSender<ServerMessage>,
) {
    let mut lines = BufReader::new(stdout).lines();
    loop {
        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => return,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => continue,
            Err(_) => return,
        };
        match ServerMessage::parse(&line) {
            Ok(message) => {
                let _ = messages.send(message);
            }
            // The line is not logged, since it may be a sign-in URL in an unexpected shape.
            Err(error) => log!("Ignored a message from the server: {error}"),
        }
    }
}

/// The last part of the server's stderr.
#[derive(Clone, Default)]
struct StderrTail(Arc<Mutex<Vec<u8>>>);

impl StderrTail {
    /// Passes stderr on to the shell's own and keeps the end of it.
    async fn follow(self, mut stderr: impl AsyncRead + Unpin) {
        let mut chunk = [0; 4096];
        while let Ok(length @ 1..) = stderr.read(&mut chunk).await {
            let _ = tokio::io::stderr().write_all(&chunk[..length]).await;
            self.append(&chunk[..length]);
        }
    }

    /// Adds output and forgets what no longer fits.
    fn append(&self, output: &[u8]) {
        let mut tail = self.0.lock().expect("no panic while appending");
        tail.extend_from_slice(output);
        let excess = tail.len().saturating_sub(STDERR_BYTES);
        tail.drain(..excess);
    }

    /// The kept output as text.
    fn text(&self) -> String {
        let tail = self.0.lock().expect("no panic while appending");
        String::from_utf8_lossy(&tail).trim().to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs a shell script in place of the server.
    fn start(script: &str) -> Sidecar {
        Sidecar::start(Launch {
            program: "/bin/sh".into(),
            arguments: vec!["-c".into(), script.into()],
            environment: vec![("PATH".into(), "/usr/bin:/bin".into())],
        })
    }

    /// Waits for a state; a wrong implementation would otherwise hang the test run.
    async fn wait_for(sidecar: &Sidecar, accept: impl FnMut(&State) -> bool) -> State {
        timeout(Duration::from_secs(20), sidecar.watch().wait_for(accept))
            .await
            .expect("the state is reached in time")
            .expect("the supervisor runs")
            .clone()
    }

    /// Prints `ready` and answers every sign-in with the request it got, as a query.
    const SERVER: &str = r#"
        echo 'not json'
        echo '{"type":"ready","url":"http://127.0.0.1:4000"}'
        while read -r line; do
            case "$line" in
                *shutdown*) exit 0 ;;
                *first*) echo '{"type":"login","url":"http://127.0.0.1:4000/first"}' ;;
                *crash*) kill -9 $$ ;;
                *) echo '{"type":"login","url":"http://127.0.0.1:4000/other"}' ;;
            esac
        done
    "#;

    /// A sign-in that continues at `path`.
    fn login_to(path: &str) -> LoginRequest {
        LoginRequest {
            redirect: Some(path.into()),
            fresh: false,
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn answers_sign_ins_in_order_and_stops() {
        let sidecar = start(SERVER);
        let (first, other) = (login_to("/first"), login_to("/other"));
        let (first, other) = tokio::join!(sidecar.login(&first), sidecar.login(&other));
        // Mixing these up would send a window to another window's page.
        assert_eq!(first.unwrap().path(), "/first");
        assert_eq!(other.unwrap().path(), "/other");

        sidecar.shutdown().await;
        // The app exits only after this, so nothing may be left running.
        assert_eq!(wait_for(&sidecar, |_| true).await, State::Stopped);
        // The exit event asks once more, which must not hang.
        sidecar.shutdown().await;
        // A page may still try to sign in while the app quits.
        assert!(sidecar.login(&LoginRequest::default()).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failed_start_keeps_the_reason_and_can_be_retried() {
        let directory = std::env::temp_dir().join(format!("redoor-shell-{}", std::process::id()));
        let marker = directory.display();
        // The first start fails like a server whose directory is in use; the next one works.
        let sidecar = start(&format!(
            "if mkdir '{marker}'; then echo 'directory is in use' >&2; exit 1; fi; rmdir '{marker}'\n{SERVER}"
        ));
        let failed = wait_for(&sidecar, |state| !matches!(state, State::Starting(_))).await;
        let State::Failed(failure) = failed else {
            panic!("the first start fails, got {failed:?}");
        };
        // This is the text that tells the user to stop the other server.
        assert_eq!(failure.details, "directory is in use");
        // Waiting for a server that does not come would leave a window hanging.
        assert!(sidecar.login(&LoginRequest::default()).await.is_err());

        sidecar.retry();
        // Retry must start a new process.
        wait_for(&sidecar, |state| matches!(state, State::Ready(_))).await;
        sidecar.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn restarts_after_a_crash() {
        let sidecar = start(SERVER);
        wait_for(&sidecar, |state| matches!(state, State::Ready(_))).await;
        let mut states = sidecar.watch();
        states.mark_unchanged();
        sidecar
            .requests
            .send(Request::Login(login_to("/crash"), oneshot::channel().0))
            .unwrap();
        // The crash is noticed before the new server is used.
        timeout(Duration::from_secs(20), states.changed())
            .await
            .expect("the crash is noticed")
            .unwrap();
        // A sign-in during the restart waits for the new server.
        assert!(sidecar.login(&login_to("/first")).await.is_ok());
        sidecar.shutdown().await;
    }

    #[test]
    fn keeps_only_the_end_of_stderr() {
        let tail = StderrTail::default();
        tail.append(&[b'a'; STDERR_BYTES]);
        tail.append(b"the reason\n");
        let text = tail.text();
        // The reason of a failure is at the end, and the page must stay readable.
        assert!(text.ends_with("the reason"));
        assert!(text.len() < STDERR_BYTES);
    }
}
