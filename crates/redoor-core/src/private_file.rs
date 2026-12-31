//! Small private files (keys, ids, pins) that must never be readable by other users or be left
//! half-written by a crash.

use crate::atomic_rename::{AtomicRenameOutcome, rename_without_replacement};
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// Publishes a new file at `path` without replacing one another process stored meanwhile, so
/// two starting processes end up with the same content. Creates missing parent directories.
pub async fn create(path: &Path, contents: &str) -> std::io::Result<AtomicRenameOutcome> {
    let temporary = write_temporary(path, contents).await?;
    let result = rename_without_replacement(&temporary, path).await;
    if !matches!(result, Ok(AtomicRenameOutcome::Renamed)) {
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    result
}

/// Publishes `contents` at `path`, replacing what was there.
pub async fn replace(path: &Path, contents: &str) -> std::io::Result<()> {
    let temporary = write_temporary(path, contents).await?;
    let result = tokio::fs::rename(&temporary, path).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temporary).await;
    }
    result
}

/// Writes and syncs `contents` to a private file next to `path`, ready to be renamed.
async fn write_temporary(path: &Path, contents: &str) -> std::io::Result<PathBuf> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(std::io::Error::other(format!(
            "'{}' is not a file path",
            path.display()
        )));
    };
    tokio::fs::create_dir_all(parent).await?;
    let temporary = parent.join(format!(
        ".{}.{}.{}.tmp",
        name.to_string_lossy(),
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let written = async {
        let mut file = options.open(&temporary).await?;
        file.write_all(contents.as_bytes()).await?;
        file.sync_all().await
    }
    .await;
    if let Err(error) = written {
        let _ = tokio::fs::remove_file(&temporary).await;
        return Err(error);
    }
    Ok(temporary)
}
