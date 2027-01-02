//! The session files, one per browser session, and the lock their changes need.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use uuid::Uuid;

use super::SessionFile;

/// Reads the stored sessions; changing them takes [`SessionFiles::lock`].
#[derive(Clone)]
pub(super) struct SessionFiles {
    directory: PathBuf,
    /// Orders renewals against logouts, so a renewal racing a logout cannot write the
    /// just-deleted session file back.
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl SessionFiles {
    /// Prepares the private directory under `data_dir`, which keeps independent application
    /// namespaces from sharing browser sessions on disk.
    pub(super) async fn open(data_dir: &Path) -> anyhow::Result<Self> {
        let directory = data_dir.join("sessions");
        tokio::fs::create_dir_all(&directory).await?;
        #[cfg(unix)]
        ensure_private_directory(&directory).await?;
        Ok(Self {
            directory,
            lock: Arc::default(),
        })
    }

    /// Maps a syntactically valid session id to its storage path, preventing path traversal
    /// via cookies.
    fn path(&self, session_id: &str) -> Option<PathBuf> {
        Uuid::parse_str(session_id)
            .ok()
            .map(|_| self.directory.join(format!("session_{session_id}.json")))
    }

    /// Reads one session; `None` when it is missing or unreadable, which every caller treats
    /// as no session. A decision to change the session must be based on a read made while
    /// holding the [`SessionFilesEdit`].
    pub(super) async fn read(&self, session_id: &str) -> Option<SessionFile> {
        read_session_file(&self.path(session_id)?).await
    }

    /// Every readable session whose file name matches its id; any other file is never let in.
    pub(super) async fn list(&self) -> anyhow::Result<Vec<SessionFile>> {
        let mut sessions = Vec::new();
        let mut entries = tokio::fs::read_dir(&self.directory).await?;
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            if let Some(session) = read_session_file(&path).await
                && self.path(&session.session_id).as_deref() == Some(path.as_path())
            {
                sessions.push(session);
            }
        }
        Ok(sessions)
    }

    /// Waits until nobody else changes session files and returns the right to do so.
    pub(super) async fn lock(&self) -> SessionFilesEdit<'_> {
        SessionFilesEdit {
            files: self,
            _guard: self.lock.lock().await,
        }
    }
}

/// Proves that no other request changes session files, and holds every operation that does.
pub(super) struct SessionFilesEdit<'a> {
    files: &'a SessionFiles,
    _guard: tokio::sync::MutexGuard<'a, ()>,
}

impl SessionFilesEdit<'_> {
    /// Writes through a temporary file so a crash cannot leave a partially valid JSON session.
    pub(super) async fn write(&self, session: &SessionFile) -> anyhow::Result<()> {
        let session_id = &session.session_id;
        let path = self
            .files
            .path(session_id)
            .ok_or_else(|| anyhow::anyhow!("session id is not a UUID"))?;
        let temporary_path = self
            .files
            .directory
            .join(format!(".session_{session_id}.tmp"));
        let contents = serde_json::to_vec(session)?;
        write_private_file(&temporary_path, &contents).await?;
        tokio::fs::rename(&temporary_path, &path).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).await?;
        }
        Ok(())
    }

    /// Removes one session; one that is already gone counts as removed.
    pub(super) async fn remove(&self, session_id: &str) -> anyhow::Result<()> {
        let Some(path) = self.files.path(session_id) else {
            return Ok(());
        };
        match tokio::fs::remove_file(path).await {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// Removes every session file that `keep` refuses; `None` stands for a file that is not a
    /// valid session.
    pub(super) async fn retain(
        &self,
        keep: impl Fn(Option<&SessionFile>) -> bool,
    ) -> anyhow::Result<()> {
        let mut entries = tokio::fs::read_dir(&self.files.directory).await?;
        while let Some(entry) = entries.next_entry().await? {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !name.starts_with("session_") || !name.ends_with(".json") {
                continue;
            }
            let Ok(contents) = tokio::fs::read(&path).await else {
                continue;
            };
            let session = serde_json::from_slice::<SessionFile>(&contents).ok();
            if !keep(session.as_ref()) {
                let _ = tokio::fs::remove_file(&path).await;
            }
        }
        Ok(())
    }
}

/// Reads and parses a session file; `None` when it is missing or unreadable.
async fn read_session_file(path: &Path) -> Option<SessionFile> {
    let contents = tokio::fs::read(path).await.ok()?;
    serde_json::from_slice(&contents).ok()
}

/// Writes bytes with mode 0600 so local users cannot steal bearer session IDs from disk.
async fn write_private_file(path: &Path, contents: &[u8]) -> anyhow::Result<()> {
    use tokio::io::AsyncWriteExt;

    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await?;
    file.write_all(contents).await?;
    file.sync_all().await?;
    Ok(())
}

/// Ensures the sessions directory is owned by this process user and mode 0700.
#[cfg(unix)]
async fn ensure_private_directory(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).await?;
    let metadata = tokio::fs::metadata(path).await?;
    let mode = metadata.mode() & 0o777;
    if mode != 0o700 {
        anyhow::bail!(
            "session directory '{}' must be mode 0700, found {:o}",
            path.display(),
            mode
        );
    }
    let uid = nix::unistd::Uid::current().as_raw();
    if metadata.uid() != uid {
        anyhow::bail!(
            "session directory '{}' must be owned by uid {}, found {}",
            path.display(),
            uid,
            metadata.uid()
        );
    }
    Ok(())
}
