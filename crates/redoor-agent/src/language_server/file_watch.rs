//! Tells a language server about files that changed outside the editor, such as after
//! `git pull` or code generation, when the server does not watch files itself.
//!
//! `tsc --lsp` watches files only where the OS can watch a whole tree at once; on Linux it logs
//! "file watching: disabled" and keeps serving what it read first until the client reports a
//! change. Watching every directory of a project from the agent would cost thousands of inotify
//! watches, so the agent compares modification times instead, only while a window is attached
//! and with a bounded share of one CPU core.
//!
//! Not noticed are changes outside the project root, behind symlinks, in
//! [`SKIPPED_DIRECTORIES`], and in Git-ignored files once a project has more than
//! [`MAX_ENTRIES`] entries. Restarting the server picks them up.

use super::logs::ServerLogs;
use super::proxy::file_uri;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

/// Shortest pause between two scans.
const SCAN_INTERVAL: Duration = Duration::from_secs(3);
/// Pause after a scan as a multiple of how long it took, which keeps the scanning of a huge
/// or slow tree at about 5 % of one core.
const PAUSE_PER_SCAN: u32 = 20;
/// Entries one scan may visit, which bounds its memory and time.
const MAX_ENTRIES: usize = 50_000;
/// Directories without project sources that are often larger than the project. Dependencies
/// are among them: they change with an install, after which the server is best restarted.
/// Other hidden directories are scanned, because frameworks generate types into them, such
/// as `.next/types` or `.svelte-kit`.
const SKIPPED_DIRECTORIES: [&str; 14] = [
    "node_modules",
    "bower_components",
    "target",
    ".git",
    ".hg",
    ".svn",
    ".jj",
    ".cache",
    ".parcel-cache",
    ".turbo",
    ".pnpm-store",
    ".yarn",
    ".venv",
    ".direnv",
];

/// How a file differs from the previous scan, numbered as LSP's `FileChangeType`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum FileChangeKind {
    Created = 1,
    Changed = 2,
    Deleted = 3,
}

/// One changed file.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct FileChange {
    pub(crate) path: PathBuf,
    pub(crate) kind: FileChangeKind,
}

/// Parameters of `workspace/didChangeWatchedFiles`.
pub(crate) fn change_params(changes: &[FileChange]) -> Value {
    let changes: Vec<_> = changes
        .iter()
        .filter_map(|change| {
            Some(json!({"uri": file_uri(&change.path)?, "type": change.kind as u8}))
        })
        .collect();
    json!({"changes": changes})
}

/// What identifies the content of a file without reading it.
type Fingerprint = (Option<SystemTime>, u64);

/// The previous scan of one project.
struct FileScanner {
    root: PathBuf,
    /// Lowercase file extensions to watch (without leading dot). Empty watches all files.
    extensions: HashSet<String>,
    /// `None` before the first scan, which only records what is there.
    known: Option<HashMap<PathBuf, Fingerprint>>,
    /// Ignored files are scanned too, because generated sources usually are ignored, until a
    /// project turns out to be too large for that.
    respect_gitignore: bool,
}

/// The project has too many files to scan.
#[derive(Debug, PartialEq, Eq)]
struct TooManyFiles;

impl FileScanner {
    /// Prepares scans of `root` for files matching `extensions`.
    fn new(root: PathBuf, extensions: HashSet<String>) -> Self {
        Self {
            root,
            extensions,
            known: None,
            respect_gitignore: false,
        }
    }

    /// Compares the project with the previous scan. Blocking.
    fn scan(&mut self) -> Result<Vec<FileChange>, TooManyFiles> {
        let files = match self.files() {
            Ok(files) => files,
            Err(TooManyFiles) if !self.respect_gitignore => {
                // The two selections cannot be compared, so this scan starts over.
                self.respect_gitignore = true;
                self.known = None;
                self.files()?
            }
            Err(TooManyFiles) => return Err(TooManyFiles),
        };
        let mut changes = Vec::new();
        if let Some(known) = &mut self.known {
            for (path, fingerprint) in &files {
                let kind = match known.remove(path) {
                    None => FileChangeKind::Created,
                    Some(previous) if previous != *fingerprint => FileChangeKind::Changed,
                    Some(_) => continue,
                };
                changes.push(FileChange {
                    path: path.clone(),
                    kind,
                });
            }
            changes.extend(known.drain().map(|(path, _)| FileChange {
                path,
                kind: FileChangeKind::Deleted,
            }));
            changes.sort();
        }
        self.known = Some(files);
        Ok(changes)
    }

    /// Fingerprints of the files `tsc` reads: sources, `package.json` and `tsconfig.json`.
    fn files(&self) -> Result<HashMap<PathBuf, Fingerprint>, TooManyFiles> {
        let walk = ignore::WalkBuilder::new(&self.root)
            .standard_filters(false)
            .git_ignore(self.respect_gitignore)
            .parents(self.respect_gitignore)
            .filter_entry(|entry| {
                !entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| SKIPPED_DIRECTORIES.contains(&name))
            })
            .build();
        let mut files = HashMap::new();
        for (visited, entry) in walk.enumerate() {
            if visited >= MAX_ENTRIES {
                return Err(TooManyFiles);
            }
            // Files disappear while the tree is walked; the next scan sees the rest.
            let Ok(entry) = entry else { continue };
            if !self.is_watched(entry.path()) {
                continue;
            }
            if let Ok(metadata) = entry.metadata()
                && metadata.is_file()
            {
                let fingerprint = (metadata.modified().ok(), metadata.len());
                files.insert(entry.into_path(), fingerprint);
            }
        }
        Ok(files)
    }
    /// Whether a file's extension is among those this server cares about.
    fn is_watched(&self, path: &Path) -> bool {
        if self.extensions.is_empty() {
            return true;
        }
        path.extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                self.extensions.contains(extension)
                    || self.extensions.contains(&extension.to_ascii_lowercase())
            })
    }
}

/// Reports changes below `root` while `attached` is true, until the receiver goes away.
///
/// While nobody is attached nothing is scanned; the first scan after that reports what
/// changed meanwhile.
pub(crate) async fn watch_files(
    root: PathBuf,
    extensions: HashSet<String>,
    mut attached: watch::Receiver<bool>,
    changes: mpsc::Sender<Vec<FileChange>>,
    logs: ServerLogs,
) {
    let mut scanner = FileScanner::new(root, extensions);
    loop {
        let started = Instant::now();
        let scanned = tokio::task::spawn_blocking(move || {
            let changes = scanner.scan();
            (scanner, changes)
        })
        .await;
        let Ok((returned, result)) = scanned else {
            return;
        };
        scanner = returned;
        match result {
            Ok(changed) if changed.is_empty() => {}
            Ok(changed) => {
                if changes.send(changed).await.is_err() {
                    return;
                }
            }
            Err(TooManyFiles) => {
                logs.redoor(
                    "The project has too many files to notice changes made outside the editor; restart the server to pick them up",
                );
                return;
            }
        }
        tokio::time::sleep(SCAN_INTERVAL.max(started.elapsed() * PAUSE_PER_SCAN)).await;
        if attached.wait_for(|attached| *attached).await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_core::test_support::TempDir;

    /// Changes, new and deleted sources are found; dependencies and other files are not.
    #[test]
    fn scan_reports_changes_since_the_previous_one() {
        let directory = TempDir::create();
        let root = directory.path();
        for path in ["src", "node_modules/dep", "generated", ".next/types"] {
            std::fs::create_dir_all(root.join(path)).unwrap();
        }
        std::fs::create_dir(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "generated\n").unwrap();
        std::fs::write(root.join("src/a.ts"), "1").unwrap();
        std::fs::write(root.join("src/gone.tsx"), "1").unwrap();
        let extensions = ["ts", "tsx", "json"]
            .into_iter()
            .map(String::from)
            .collect();
        let mut scanner = FileScanner::new(root.to_path_buf(), extensions);
        // The server reads the files itself at first, so there is nothing to report.
        assert_eq!(scanner.scan(), Ok(vec![]));

        std::fs::write(root.join("src/a.ts"), "longer").unwrap();
        std::fs::remove_file(root.join("src/gone.tsx")).unwrap();
        std::fs::write(root.join("generated/api.ts"), "1").unwrap();
        std::fs::write(root.join(".next/types/routes.d.ts"), "1").unwrap();
        std::fs::write(root.join(".git/x.json"), "1").unwrap();
        std::fs::write(root.join("src/readme.md"), "1").unwrap();
        std::fs::write(root.join("node_modules/dep/index.d.ts"), "1").unwrap();
        let change = |path: &str, kind| FileChange {
            path: root.join(path),
            kind,
        };
        // Generated sources count although Git ignores them or their directory is hidden.
        assert_eq!(
            scanner.scan(),
            Ok(vec![
                change(".next/types/routes.d.ts", FileChangeKind::Created),
                change("generated/api.ts", FileChangeKind::Created),
                change("src/a.ts", FileChangeKind::Changed),
                change("src/gone.tsx", FileChangeKind::Deleted),
            ])
        );
        // Each change is reported once.
        assert_eq!(scanner.scan(), Ok(vec![]));
    }

    /// The change types are LSP's numbers.
    #[test]
    fn changes_are_encoded_for_the_server() {
        let params = change_params(&[FileChange {
            path: "/a b.ts".into(),
            kind: FileChangeKind::Deleted,
        }]);
        // Servers compare URIs, so the path must be encoded.
        assert_eq!(
            params,
            json!({"changes": [{"uri": "file:///a%20b.ts", "type": 3}]})
        );
    }
}
