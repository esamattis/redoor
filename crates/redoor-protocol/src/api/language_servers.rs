//! Language servers: LSP processes the agent runs next to a project's files for the editor.
//!
//! They are only ever started by an explicit request, belong to the agent process and stop
//! by themselves when nobody uses them.

use crate::ids::{LanguageServerId, UnixTimestampMillis};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use ts_rs::TS;

/// The language servers redoor knows how to find and start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LanguageServerKind {
    /// The server built into TypeScript 7 and later (`tsc --lsp --stdio`).
    Typescript,
    RustAnalyzer,
}

/// Asks which language server fits one file. Answering never executes project code or the
/// language server, because opening a file must not run anything from its repository.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DiscoverLanguageServerRequest {
    /// Absolute path of the file shown in the editor.
    pub path: String,
}

/// The language server that fits a file, if redoor supports its language and the file is
/// inside a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DiscoverLanguageServerResponse {
    pub candidate: Option<LanguageServerCandidate>,
}

/// One supported project a file belongs to and what was found to serve it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerCandidate {
    pub kind: LanguageServerKind,
    /// Absolute project root the server would run in; one server runs per kind and root.
    pub project_root: String,
    /// Where the project's configuration is keyed: `project_root` with its links resolved, or
    /// the same directory in the main worktree when the project is in a linked Git worktree,
    /// so worktrees share it.
    pub config_root: String,
    /// The executable found, or `None` when a custom command is needed.
    pub executable: Option<String>,
    /// Version when it is readable without executing anything.
    pub version: Option<String>,
    /// Why `executable` is `None`, for people.
    pub problem: Option<String>,
}

/// Starts a language server, or returns the one already running for the same kind and root.
///
/// The custom configuration travels with the request instead of living on the agent, because
/// it is the user's setting, not the device's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct StartLanguageServerRequest {
    pub kind: LanguageServerKind,
    /// Absolute project root, as discovery reported it.
    pub project_root: String,
    /// Program and arguments replacing the discovered command. A program with a slash but no
    /// leading one is relative to the project root; a bare name is looked up in `PATH`.
    pub command: Option<Vec<String>>,
    /// Extra environment variables of the process.
    pub env: BTreeMap<String, String>,
    /// Server settings: sent as `initializationOptions` and answered to
    /// `workspace/configuration`. An object, or null for none.
    #[ts(type = "unknown")]
    pub settings: serde_json::Value,
}

/// Where a language server is in its life.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum LanguageServerStatus {
    /// The process runs but has not answered `initialize` yet.
    Starting,
    Running,
    /// The process is gone. The entry is kept for a while so its logs can explain why.
    Stopped {
        reason: LanguageServerStopReason,
        /// Details for people, such as the exit code or the failure to start.
        message: String,
        at: UnixTimestampMillis,
    },
}

/// Why a language server is no longer running.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LanguageServerStopReason {
    /// Someone stopped or restarted it.
    Requested,
    /// Attached, but not used for an hour.
    Idle,
    /// No window was attached for ten minutes.
    Detached,
    /// It could not start or exited by itself.
    Failed,
}

/// Resource use of a language server including every process it started, since
/// rust-analyzer does much of its work in `cargo` and proc-macro children.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerUsage {
    /// Resident memory in bytes.
    #[ts(type = "number")]
    pub memory_bytes: u64,
    /// CPU use since the previous sample in percent of one core, so it can exceed 100.
    /// `None` until there are two samples to compare.
    pub cpu_percent: Option<f64>,
    pub process_count: u32,
}

/// Work a language server does before its answers are complete, such as indexing or a
/// compiler run, so people know why results are missing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerActivity {
    /// What it does, for example "Indexing".
    pub title: String,
    /// Details that change while it works, for example "12/340 (serde)".
    pub message: Option<String>,
    /// Progress from 0 to 100, when the server knows it.
    pub percentage: Option<u32>,
}

/// One language server run of an agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerInfo {
    pub id: LanguageServerId,
    pub kind: LanguageServerKind,
    pub project_root: String,
    /// The configuration key discovery reports for `project_root`.
    pub config_root: String,
    /// Program and arguments that were started.
    pub command: Vec<String>,
    /// Version the server reported in its `initialize` result.
    pub version: Option<String>,
    pub status: LanguageServerStatus,
    pub started_at: UnixTimestampMillis,
    /// When a window last edited, opened a file or asked the server something.
    pub last_used_at: UnixTimestampMillis,
    /// Whether an editor window is attached.
    pub attached: bool,
    /// What it is busy with; `None` while it is quiet. A starting server is busy as well.
    pub activity: Option<LanguageServerActivity>,
    /// `None` once the server stopped or when the platform does not tell.
    pub usage: Option<LanguageServerUsage>,
}

/// Every language server of an agent, running ones and recently stopped ones, oldest first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerList {
    pub servers: Vec<LanguageServerInfo>,
}

/// Where a language server log line came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LanguageServerLogSource {
    /// Start, stop, attach and similar events recorded by redoor.
    Redoor,
    Stderr,
    /// `window/logMessage` and `window/showMessage` notifications.
    Server,
}

/// One log line. Protocol traffic is never logged, because it contains the user's source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerLogLine {
    /// Increases by one per line of a server, so a reader can ask for what follows.
    #[ts(type = "number")]
    pub seq: u64,
    pub at: UnixTimestampMillis,
    pub source: LanguageServerLogSource,
    pub text: String,
}

/// Retained log lines after the requested position, oldest first and bounded in size; read
/// again after the last `seq` until `lines` is empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerLogResponse {
    pub lines: Vec<LanguageServerLogLine>,
}

/// Lifecycle events sent as text frames on a language server websocket. LSP messages travel
/// as binary frames.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum LanguageServerEvent {
    /// This window is attached and may send messages.
    Ready,
    /// What the server is busy with: sent right after `ready` and whenever it changes. Not a
    /// final event.
    Activity {
        activity: Option<LanguageServerActivity>,
    },
    /// Another window is attached; attach again with `take_over=true` to replace it.
    InUse,
    /// Another window took the server over.
    TakenOver,
    /// The server stopped or no longer exists.
    Stopped {
        reason: Option<LanguageServerStopReason>,
        message: String,
    },
}
