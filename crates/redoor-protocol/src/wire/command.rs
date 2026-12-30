//! Commands the server sends to agents and the shared types their responses use.

use crate::api::files::LsEntry;
use crate::wire::request;
use serde::{Deserialize, Serialize};

/// Every operation the server can ask an agent to perform; one enum keeps the wire contract
/// and the agent's dispatch match exhaustive. Each variant's payload is the request struct
/// that also names the command's response type (see [`request::AgentRequest`]).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum Command {
    ListPartials(request::ListPartials),
    ProbePartial(request::ProbePartial),
    ReadPartial(request::ReadPartial),
    DeletePartial(request::DeletePartial),
    PersistPartial(request::PersistPartial),
    HashSegments(request::HashSegments),
    Exec(request::Exec),
    Ls(request::Ls),
    FileSearch(request::FileSearch),
    ContentGrep(request::ContentGrep),
    ReadLineExcerpts(request::ReadLineExcerpts),
    RawDownload(request::RawDownload),
    TarDownload(request::TarDownload),
    RawUpload(request::RawUpload),
    EditFile(request::EditFile),
    TarUpload(request::TarUpload),
    LocalCopyFile(request::LocalCopyFile),
    LocalCopyDirectory(request::LocalCopyDirectory),
    LocalMove(request::LocalMove),
    RawDelete(request::RawDelete),
    Trash(request::Trash),
    ListTrash(request::ListTrash),
    EmptyTrash(request::EmptyTrash),
    RestoreTrash(request::RestoreTrash),
    CreateDirectory(request::CreateDirectory),
    RenamePath(request::RenamePath),
    ChownPath(request::ChownPath),
    ChmodPath(request::ChmodPath),
    ListAccounts(request::ListAccounts),
    Metadata(request::Metadata),
    DirectorySize(request::DirectorySize),
    GitContext(request::GitContext),
    GitStatus(request::GitStatus),
    GitDirectoryEntries(request::GitDirectoryEntries),
    GitFileBases(request::GitFileBases),
    GitDiff(request::GitDiff),
    GitRevisionTree(request::GitRevisionTree),
    GitRevisionContent(request::GitRevisionContent),
    GitCommitDiff(request::GitCommitDiff),
    GitLog(request::GitLog),
    GitCommitNeighbors(request::GitCommitNeighbors),
    GitRefList(request::GitRefList),
    GitWorktreeList(request::GitWorktreeList),
    GitWorktreeStatus(request::GitWorktreeStatus),
    GitRevisionStat(request::GitRevisionStat),
    GitDownload(request::GitDownload),
    SelectionDownload(request::SelectionDownload),
    MoveMetadata(request::MoveMetadata),
    DeleteMoveSource(request::DeleteMoveSource),
    OpenPath(request::OpenPath),
    Echo(request::Echo),
    GetAgentDetails(request::GetAgentDetails),
    GetLoggingLevel(request::GetLoggingLevel),
    SetLoggingLevel(request::SetLoggingLevel),
    Restart(request::Restart),
    SelfExec(request::SelfExec),
    CreateTerminal(request::CreateTerminal),
    CloseTerminal(request::CloseTerminal),
    DiscoverLanguageServer(request::DiscoverLanguageServer),
    ListLanguageServers(request::ListLanguageServers),
    StartLanguageServer(request::StartLanguageServer),
    RestartLanguageServer(request::RestartLanguageServer),
    StopLanguageServer(request::StopLanguageServer),
    LanguageServerLogs(request::LanguageServerLogs),
    SystemdOverview(request::SystemdOverview),
    SystemdListUnits(request::SystemdListUnits),
    SystemdUnitDetails(request::SystemdUnitDetails),
    SystemdUnitAction(request::SystemdUnitAction),
    SystemdDaemonReload(request::SystemdDaemonReload),
    SystemdSetLinger(request::SystemdSetLinger),
    SystemdPathStatus(request::SystemdPathStatus),
    SystemdJournal(request::SystemdJournal),
}

impl Command {
    /// Short operator-facing label without large or sensitive payloads.
    pub fn summary(&self) -> String {
        match self {
            Self::ListPartials(_) => "ListPartials".into(),
            Self::ProbePartial(_) => "ProbePartial".into(),
            Self::ReadPartial(_) => "ReadPartial".into(),
            Self::DeletePartial(_) => "DeletePartial".into(),
            Self::PersistPartial(_) => "PersistPartial".into(),
            Self::HashSegments(_) => "HashSegments".into(),
            Self::Ls(request) => match &request.path {
                Some(path) => format!("Ls path={path}"),
                None => "Ls path=.".to_string(),
            },
            Self::FileSearch(request) => format!(
                "FileSearch path={} query={} timeout={}s include_hidden={} respect_gitignore={} case_sensitivity={:?} directories_only={}",
                request.path,
                request.query,
                request.timeout_seconds,
                request.include_hidden,
                request.respect_gitignore,
                request.case_sensitivity,
                request.directories_only
            ),
            Self::ContentGrep(request) => format!(
                "ContentGrep path={} query={} timeout={}s include_hidden={} respect_gitignore={} fixed_string={} case_sensitivity={:?} before_context={} after_context={}",
                request.path,
                request.query,
                request.timeout_seconds,
                request.include_hidden,
                request.respect_gitignore,
                request.fixed_string,
                request.case_sensitivity,
                request.before_context,
                request.after_context
            ),
            Self::ReadLineExcerpts(request) => format!(
                "ReadLineExcerpts files={} lines={} context={}",
                request.request.files.len(),
                request.request.line_count(),
                request.request.context
            ),
            Self::RawDownload(request) => {
                let path = &request.path;
                match (request.range_start, request.range_end) {
                    (Some(start), Some(end)) => {
                        format!("RawDownload path={path} range={start}-{end}")
                    }
                    (Some(start), None) => format!("RawDownload path={path} range_start={start}"),
                    (None, Some(end)) => format!("RawDownload path={path} range_end={end}"),
                    (None, None) => format!("RawDownload path={path}"),
                }
            }
            Self::TarDownload(request) => format!(
                "TarDownload path={} include_root={}",
                request.path, request.include_root
            ),
            Self::Exec(_) => "Exec".to_owned(),
            Self::RawUpload(request) => format!(
                "RawUpload path={} on_existing={:?}",
                request.path, request.on_existing
            ),
            Self::EditFile(request) => format!("EditFile path={}", request.path),
            Self::TarUpload(request) => format!(
                "TarUpload path={} on_existing={:?}",
                request.path, request.on_existing
            ),
            Self::LocalCopyFile(request) => format!(
                "LocalCopyFile source={} dest={} on_existing={:?}",
                request.source_path, request.dest_path, request.on_existing
            ),
            Self::LocalCopyDirectory(request) => format!(
                "LocalCopyDirectory source={} dest={} on_existing={:?}",
                request.source_path, request.dest_path, request.on_existing
            ),
            Self::LocalMove(request) => format!(
                "LocalMove source={} dest={} directory={} on_existing={:?}",
                request.source_path,
                request.dest_path,
                request.source_is_directory,
                request.on_existing
            ),
            Self::RawDelete(request) => format!("RawDelete path={}", request.path),
            Self::Trash(request) => format!("Trash path={}", request.path),
            Self::ListTrash(_) => "ListTrash".to_string(),
            Self::EmptyTrash(_) => "EmptyTrash".to_string(),
            Self::RestoreTrash(request) => format!(
                "RestoreTrash location={} item={} destination={}",
                request.location_id, request.item_id, request.destination_path
            ),
            Self::CreateDirectory(request) => format!("CreateDirectory path={}", request.path),
            Self::RenamePath(request) => format!(
                "RenamePath dir={} old={} new={}",
                request.dir, request.old, request.new
            ),
            Self::ChownPath(request) => format!(
                "ChownPath path={} owner={:?} group={:?}",
                request.path, request.owner, request.group
            ),
            Self::ChmodPath(request) => format!(
                "ChmodPath path={} permissions={:#o}",
                request.path, request.permissions
            ),
            Self::ListAccounts(_) => "ListAccounts".to_string(),
            Self::Metadata(request) => format!("Metadata path={}", request.path),
            Self::DirectorySize(request) => format!(
                "DirectorySize path={} timeout={}s",
                request.path, request.timeout_seconds
            ),
            Self::GitContext(request) => format!("GitContext path={}", request.path),
            Self::GitStatus(request) => {
                format!("GitStatus path={} all={}", request.path, request.all)
            }
            Self::GitDirectoryEntries(request) => {
                format!("GitDirectoryEntries path={}", request.path)
            }
            Self::GitFileBases(request) => format!("GitFileBases path={}", request.path),
            Self::GitDiff(request) => format!(
                "GitDiff files={} mode={:?}",
                request.files.len(),
                request.mode
            ),
            Self::GitRevisionTree(request) => {
                format!("GitRevisionTree path={} rev={}", request.path, request.rev)
            }
            Self::GitRevisionContent(request) => {
                format!(
                    "GitRevisionContent path={} rev={}",
                    request.path, request.rev
                )
            }
            Self::GitCommitDiff(request) => {
                format!(
                    "GitCommitDiff path={} rev={} all={}",
                    request.path, request.rev, request.all
                )
            }
            Self::GitLog(request) => format!(
                "GitLog path={} rev={} skip={} limit={}",
                request.path,
                request.rev.as_deref().unwrap_or("HEAD"),
                request.page.skip,
                request.page.limit
            ),
            Self::GitCommitNeighbors(request) => {
                format!(
                    "GitCommitNeighbors path={} rev={}",
                    request.path, request.rev
                )
            }
            Self::GitRefList(request) => format!(
                "GitRefList path={} kind={:?} sort={:?} skip={} limit={}",
                request.path, request.kind, request.sort, request.page.skip, request.page.limit
            ),
            Self::GitWorktreeList(request) => format!("GitWorktreeList path={}", request.path),
            Self::GitWorktreeStatus(request) => {
                format!("GitWorktreeStatus paths={}", request.paths.len())
            }
            Self::GitRevisionStat(request) => {
                format!("GitRevisionStat path={} rev={}", request.path, request.rev)
            }
            Self::GitDownload(request) => format!(
                "GitDownload path={} rev={} include_root={}",
                request.path, request.rev, request.include_root
            ),
            Self::SelectionDownload(request) => format!(
                "SelectionDownload directory={} entries={} rev={:?}",
                request.directory,
                request.names.len(),
                request.rev
            ),
            Self::MoveMetadata(request) => format!("MoveMetadata path={}", request.path),
            Self::DeleteMoveSource(request) => format!("DeleteMoveSource path={}", request.path),
            Self::OpenPath(request) => format!("OpenPath path={}", request.path),
            // Echo bodies can be large or sensitive, so only the command name is logged.
            Self::Echo(_) => "Echo".to_string(),
            Self::GetAgentDetails(_) => "GetAgentDetails".to_string(),
            Self::GetLoggingLevel(_) => "GetLoggingLevel".to_string(),
            Self::SetLoggingLevel(request) => format!("SetLoggingLevel level={}", request.level),
            Self::Restart(_) => "Restart".to_string(),
            Self::SelfExec(request) => format!("SelfExec path={}", request.path),
            Self::CreateTerminal(request) => {
                format!("CreateTerminal id={} cwd={}", request.id, request.cwd)
            }
            Self::CloseTerminal(request) => format!("CloseTerminal id={}", request.id),
            Self::DiscoverLanguageServer(request) => {
                format!("DiscoverLanguageServer path={}", request.request.path)
            }
            Self::ListLanguageServers(_) => "ListLanguageServers".to_string(),
            // The command, environment and settings are the user's and may hold secrets.
            Self::StartLanguageServer(request) => format!(
                "StartLanguageServer config_id={} root={}",
                request.request.config_id, request.request.project_root
            ),
            Self::RestartLanguageServer(request) => format!(
                "RestartLanguageServer id={} config_id={} root={}",
                request.id, request.request.config_id, request.request.project_root
            ),
            Self::StopLanguageServer(request) => format!("StopLanguageServer id={}", request.id),
            Self::LanguageServerLogs(request) => format!("LanguageServerLogs id={}", request.id),
            Self::SystemdOverview(_) => "SystemdOverview".to_string(),
            Self::SystemdListUnits(request) => {
                format!("SystemdListUnits scope={}", request.scope)
            }
            Self::SystemdUnitDetails(request) => format!(
                "SystemdUnitDetails scope={} unit={}",
                request.scope, request.unit
            ),
            Self::SystemdUnitAction(request) => format!(
                "SystemdUnitAction scope={} unit={} action={}",
                request.scope,
                request.unit,
                request.action.verb()
            ),
            Self::SystemdDaemonReload(request) => {
                format!("SystemdDaemonReload scope={}", request.scope)
            }
            Self::SystemdSetLinger(request) => format!(
                "SystemdSetLinger user={} enabled={}",
                request.user, request.enabled
            ),
            Self::SystemdPathStatus(request) => {
                format!("SystemdPathStatus path={}", request.path)
            }
            Self::SystemdJournal(request) => format!(
                "SystemdJournal scope={} unit={} lines={}",
                request.scope, request.unit, request.lines
            ),
        }
    }
}

/// Carries directory metadata with its entries so clients can show either a list or details.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LsDirectoryResult {
    pub files: Vec<LsEntry>,
    pub path: String,
    pub owner: Option<String>,
    pub group: Option<String>,
    pub uid: u32,
    pub gid: u32,
    pub permissions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
/// Carries file metadata from an agent without requiring the server to inspect the remote filesystem.
pub struct LsFileResult {
    pub size: u64,
    pub path: String,
    pub owner: Option<String>,
    pub group: Option<String>,
    pub uid: u32,
    pub gid: u32,
    pub permissions: u32,
    /// Whether the agent's user may run the file. The agent answers it because only the
    /// device knows the user's groups and whether the mount allows execution.
    pub executable: bool,
}

/// Identifies one filesystem object strongly enough to refuse deletion after path replacement.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MoveSourceIdentity {
    pub device: u64,
    pub inode: u64,
    pub size: u64,
    pub modified_seconds: i64,
    pub modified_nanoseconds: i64,
    pub is_directory: bool,
}

impl MoveSourceIdentity {
    /// Captures the identity from one metadata read so every move, trash restore and conditional
    /// source deletion compares the same fields.
    #[cfg(unix)]
    pub fn from_metadata(metadata: &std::fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;

        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.len(),
            modified_seconds: metadata.mtime(),
            modified_nanoseconds: metadata.mtime_nsec(),
            is_directory: metadata.is_dir(),
        }
    }
}

/// What the destination of a raw upload must look like at publication time.
///
/// Encrypted vault writes replace whole files through staging and an atomic rename, and
/// without this check a save could silently replace a version another client wrote after
/// the editor read it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum UploadPrecondition {
    /// Creating only: an existing entry of any kind is a conflict.
    MustNotExist,
    /// Replacing only the exact file that was read; any other state is a conflict.
    Matches { identity: MoveSourceIdentity },
}

/// Returns move-specific metadata without exposing filesystem identity through the public API.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MoveMetadataResult {
    pub file_size: u64,
    pub is_file: bool,
    pub is_dir: bool,
    pub identity: MoveSourceIdentity,
}

/// What a path is at a Git revision, as far as copying or downloading it is concerned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GitRevisionStatKind {
    /// A regular or executable file, with its size read from the object header.
    File {
        size: u64,
        /// Git's `100755` mode, so a restored script is still runnable.
        executable: bool,
    },
    Directory,
    /// Symlinks and submodules have no content a copy could write, so callers refuse them.
    Symlink,
    Submodule,
}

/// Answers [`request::GitRevisionStat`]: the entry kind and the commit the revision named.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitRevisionStatResult {
    pub commit_id: String,
    pub kind: GitRevisionStatKind,
    /// Whether [`request::GitRevisionStat::replace_target`] contains the repository's
    /// worktree root once both are resolved through the agent's filesystem. A committed tree
    /// has no `.git`, so replacing such a directory with it would delete the repository; the
    /// server refuses that.
    pub replaces_repository: bool,
}

/// Agent's echo reply, used to verify the command round trip.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EchoResult {
    pub message: String,
}

/// Classifies command failures so transports do not depend on OS-specific text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CommandErrorKind {
    NotFound,
    PermissionDenied,
    NotADirectory,
    IsDirectory,
    AlreadyExists,
    Conflict,
    InvalidInput,
    ServiceUnavailable,
    /// The server canceled the request before it finished.
    Canceled,
    /// Durable destination persistence is the explicit acknowledgement of pause.
    Paused,
    /// Resume authorization no longer identifies the opened source file.
    SourceChanged,
    /// The host does not run systemd; distinct from `NotFound` so the UI can explain it
    /// instead of reporting a missing unit.
    SystemdUnsupported,
    /// The targeted user's systemd manager does not run, so its units cannot be reached
    /// until the user logs in or linger is enabled.
    SystemdUserManagerNotRunning,
    /// A Git command reached a path outside any non-bare worktree; distinct from
    /// `InvalidInput` so the UI can leave a browsed Git revision when the path leaves the
    /// repository instead of reporting a failure.
    NotGitRepository,
    Internal,
}

impl CommandErrorKind {
    /// Converts one I/O failure into a stable command error kind.
    pub fn from_io_error(error: &std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound => Self::NotFound,
            std::io::ErrorKind::PermissionDenied => Self::PermissionDenied,
            std::io::ErrorKind::NotADirectory => Self::NotADirectory,
            std::io::ErrorKind::IsADirectory => Self::IsDirectory,
            std::io::ErrorKind::AlreadyExists => Self::AlreadyExists,
            std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData => {
                Self::InvalidInput
            }
            _ => Self::Internal,
        }
    }

    /// Severity a command failure of this kind is logged at.
    ///
    /// Only failures an operator must fix (broken permissions, internal faults) reach error
    /// level; outcomes users resolve themselves, like missing paths or name conflicts, would
    /// otherwise drown real problems in default logs.
    pub fn log_level(&self) -> crate::wire::log::Level {
        use crate::wire::log::Level;
        match self {
            Self::Internal | Self::PermissionDenied => Level::Error,
            Self::ServiceUnavailable => Level::Warning,
            Self::Canceled | Self::Paused => Level::Debug,
            Self::NotFound
            | Self::NotADirectory
            | Self::IsDirectory
            | Self::AlreadyExists
            | Self::Conflict
            | Self::InvalidInput
            | Self::SourceChanged
            | Self::SystemdUnsupported
            | Self::SystemdUserManagerNotRunning
            | Self::NotGitRepository => Level::Info,
        }
    }
}
