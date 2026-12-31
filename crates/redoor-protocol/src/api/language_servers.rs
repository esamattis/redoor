//! Language servers: LSP processes the agent runs next to a project's files for the editor.
//!
//! They are only ever started by an explicit request, belong to the agent process and stop
//! by themselves when nobody uses them.

use crate::ids::{LanguageServerId, UnixTimestampMillis};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::num::NonZeroU32;
use ts_rs::TS;

/// One language server definition the browser asks the agent to check against a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerDiscoverySpec {
    /// Stable identifier of the server definition (e.g. `"typescript"`, `"rust_analyzer"`, `"gopls"`).
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Servers of one group exclude each other, since they do the same job for a file.
    /// Without a group the server runs beside any other.
    #[serde(default)]
    pub group: Option<String>,
    /// Program and arguments; relative paths with `/` resolve against the project root.
    pub command: Vec<String>,
    /// Files or relative paths whose presence in an ancestor directory marks the project root.
    /// Empty means the server runs at `scope_path` (or the file's parent directory).
    #[serde(default)]
    pub root_markers: Vec<String>,
    /// Optional scope directory path, used as the project root when `root_markers` is empty.
    #[serde(default)]
    pub scope_path: Option<String>,
    /// `PATH` the configuration sets for the server, to look its program up in the same
    /// places as a start does. `None` means the login shell's one.
    #[serde(default)]
    pub path: Option<String>,
}

/// Asks which language servers fit one file. Answering never executes project code or the
/// language server, because opening a file must not run anything from its repository.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DiscoverLanguageServerRequest {
    /// Absolute path of the file shown in the editor.
    pub path: String,
    /// Candidate server definitions matching this file's extension, in priority order, which
    /// decides within a group.
    /// When empty, built-in autodiscovery is used.
    #[serde(default)]
    pub servers: Vec<LanguageServerDiscoverySpec>,
}

/// The language servers that fit a file; both lists are empty when none matches its language
/// and project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DiscoverLanguageServerResponse {
    /// The servers to use together: the preferred one of every group and each one without a
    /// group.
    pub candidates: Vec<LanguageServerCandidate>,
    /// The other matches of those groups, so people can switch to one of them.
    pub alternatives: Vec<LanguageServerCandidate>,
}

/// One supported project a file belongs to and what was found to serve it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanguageServerCandidate {
    /// Stable identifier of the matched server definition.
    pub config_id: String,
    /// Human-readable display name of the matched server.
    pub name: String,
    /// The definition's group, or `None` for a server that runs beside any other.
    pub group: Option<String>,
    /// Absolute project root the server would run in; one server runs per config id and root.
    pub project_root: String,
    /// The executable found, or `None` when it could not be resolved.
    pub executable: Option<String>,
    /// Version when it is readable without executing anything.
    pub version: Option<String>,
    /// Why `executable` is `None`, for people.
    pub problem: Option<String>,
}

/// How long a language server is kept without use, so people can trade the device's memory
/// against waiting for a project to load again. `None` never stops it for that reason.
///
/// A missing value means its default, which is also what an agent does that does not know
/// these limits. Zero is not a value, because such a server would stop before it is used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(export)]
pub struct LanguageServerTimeouts {
    /// Minutes since the last use, whether or not an editor window is attached.
    pub idle_minutes: Option<NonZeroU32>,
    /// Minutes without an attached editor window, such as during a page reload.
    pub detached_minutes: Option<NonZeroU32>,
}

impl Default for LanguageServerTimeouts {
    /// Long enough for a break or a reload without keeping forgotten servers around.
    fn default() -> Self {
        Self {
            idle_minutes: NonZeroU32::new(60),
            detached_minutes: NonZeroU32::new(10),
        }
    }
}

/// Starts a language server, or returns the one already running for the same config id and root.
///
/// The configuration travels with the request instead of living on the agent, because
/// it is the user's setting, not the device's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct StartLanguageServerRequest {
    /// Stable identifier of the server definition; one server runs per config id and root.
    pub config_id: String,
    /// Human-readable display name shown in the server list and logs.
    pub name: String,
    /// Directory the configuration is limited to, or `None` for a wider one. The agent only
    /// remembers it for `LanguageServerInfo`.
    #[serde(default)]
    pub config_path: Option<String>,
    /// Absolute project root, as discovery reported it.
    pub project_root: String,
    /// Program and arguments to run. A program with a slash but no leading one is relative to
    /// the project root; a bare name is looked up in `PATH`.
    pub command: Vec<String>,
    /// Extra environment variables of the process.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Server settings: sent as `initializationOptions` and answered to
    /// `workspace/configuration`. An object, or null for none.
    #[ts(type = "unknown")]
    #[serde(default)]
    pub settings: serde_json::Value,
    /// Section names under which this server requests its own settings.
    #[serde(default)]
    pub settings_sections: Vec<String>,
    /// Whether the agent polls for external file changes and sends
    /// `workspace/didChangeWatchedFiles`.
    #[serde(default)]
    pub watch_files: bool,
    /// File extensions to watch when `watch_files` is enabled (lowercase, without leading dot).
    #[serde(default)]
    pub watch_extensions: Vec<String>,
    /// When the server is stopped by itself.
    #[serde(default)]
    pub timeouts: LanguageServerTimeouts,
    /// Runs that do the same job and make place for this one. They end only once the new
    /// server's program is known to exist, so a failed switch does not cost a loaded project.
    #[serde(default)]
    pub stops: Vec<LanguageServerId>,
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
    /// Not used for longer than its idle limit.
    Idle,
    /// No window was attached for longer than its detach limit.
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
    /// Stable identifier of the server definition.
    pub config_id: String,
    /// Human-readable display name.
    pub name: String,
    /// Directory the configuration it was started with is limited to. It can lie below the
    /// project root, so the root alone does not tell which configuration a restart needs.
    #[serde(default)]
    pub config_path: Option<String>,
    pub project_root: String,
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
    /// The limits it was started with, which later changes of the user's settings do not
    /// affect.
    #[serde(default)]
    pub timeouts: LanguageServerTimeouts,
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
