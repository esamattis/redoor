//! Per-user persisted UI state document, `<data_dir>/users/<name>/state.json`.
//!
//! Everyone who signs in shares one account (vault, SSH keys, devices), but preferences and
//! the open files list are personal, so each login name gets its own document. The name is
//! the one the session signed in with, so the same person keeps one state across their
//! browsers.

use std::path::{Path, PathBuf};

use axum::{Extension, Json, extract::State, http::StatusCode, response::IntoResponse};
use redoor_protocol::api::{
    ApiErrorCode, ErrorResponse,
    user_state::{UpdateUserStateRequest, UserStateResponse},
};
use sha2::{Digest, Sha256};

use super::{access::Principal, state::ServerState};

/// File name of the UI state document in a user's directory.
pub(crate) const USER_STATE_FILE: &str = "state.json";
/// Directory of the per-user directories inside the data directory.
const USERS_DIRECTORY: &str = "users";

/// Route: `GET /api/v1/user/state`
///
/// Missing files become an empty object so first-run clients can apply schema defaults.
pub(crate) async fn get_user_state_handler(
    State(state): State<ServerState>,
    Extension(principal): Extension<Principal>,
) -> impl IntoResponse {
    let user = match principal.session_user() {
        Ok(user) => user,
        Err(error) => return error.into_response(),
    };
    let read = async {
        let directory = user_directory(&state.runtime.paths, &user.name)?;
        read_user_state(&directory.join(USER_STATE_FILE)).await
    };
    match read.await {
        Ok(stored) => Json(stored).into_response(),
        Err(error) => state_io_error(error),
    }
}

/// Route: `PUT /api/v1/user/state` replaces the signed-in user's stored document.
///
/// Replaces the on-disk document atomically so a crash cannot leave truncated JSON, then
/// deletes the user's editor buffers of files the new document no longer lists as open.
/// An update made from an older document is refused with `409`, since every window sends the
/// whole document and would otherwise undo what the others saved.
pub(crate) async fn update_user_state_handler(
    State(state): State<ServerState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<UpdateUserStateRequest>,
) -> impl IntoResponse {
    let user = match principal.session_user() {
        Ok(user) => user,
        Err(error) => return error.into_response(),
    };
    // Held across all steps, so no other update slips in after the revision was compared and
    // the cleanup sees the list this update wrote, not a later one.
    let edit = state.user_state_lock.lock().await;
    let written = async {
        let directory = prepare_user_directory(&state.runtime.paths, &user.name).await?;
        if let Some(expected) = &request.revision
            && *expected != revision(&read_contents(&directory.join(USER_STATE_FILE)).await?)
        {
            return Ok(None);
        }
        let revision = edit.write_user_state(&directory, &request.state).await?;
        edit.delete_closed_buffers(&directory, &request.state)
            .await?;
        anyhow::Ok(Some(revision))
    };

    match written.await {
        Ok(Some(revision)) => Json(UserStateResponse {
            state: request.state,
            revision,
        })
        .into_response(),
        Ok(None) => (
            StatusCode::CONFLICT,
            Json(ErrorResponse {
                code: Some(ApiErrorCode::UserStateChanged),
                error: "The settings were changed in another window".into(),
            }),
        )
            .into_response(),
        Err(error) => state_io_error(error),
    }
}

/// The one lock over users' UI state documents and editor buffers. They share it because the
/// document's open files list decides which buffers may stay.
#[derive(Clone, Default)]
pub(crate) struct UserStateLock(std::sync::Arc<tokio::sync::Mutex<()>>);

impl UserStateLock {
    /// Waits until no other request changes a document or buffer.
    pub(super) async fn lock(&self) -> UserStateEdit<'_> {
        UserStateEdit {
            _guard: self.0.lock().await,
        }
    }
}

/// Proves that no other request changes UI state documents or editor buffers, and holds every
/// operation that does.
pub(super) struct UserStateEdit<'a> {
    _guard: tokio::sync::MutexGuard<'a, ()>,
}

impl UserStateEdit<'_> {
    /// Writes through a temporary sibling so readers never observe a partial document.
    /// Pretty-printed so the file is readable when opened from the UI's settings link. Returns
    /// the revision of what was written.
    async fn write_user_state(
        &self,
        directory: &Path,
        state: &serde_json::Value,
    ) -> anyhow::Result<String> {
        let mut contents = serde_json::to_vec_pretty(state)?;
        contents.push(b'\n');
        write_private_file_atomically(
            &directory.join(".state.json.tmp"),
            &directory.join(USER_STATE_FILE),
            &contents,
        )
        .await?;
        Ok(revision(&contents))
    }
}

/// Identifies a stored document by its content, so an edit of the file by hand counts as a
/// change too and nothing has to be added to the document itself.
fn revision(contents: &[u8]) -> String {
    Sha256::digest(contents)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Reads a user's document, treating a missing file as `{}` rather than an error.
async fn read_user_state(path: &Path) -> anyhow::Result<UserStateResponse> {
    let contents = read_contents(path).await?;
    let state = if contents.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_slice(&contents).map_err(|error| {
            anyhow::anyhow!(
                "failed to parse user state file '{}': {error}",
                path.display()
            )
        })?
    };
    Ok(UserStateResponse {
        state,
        revision: revision(&contents),
    })
}

/// Reads the bytes of a user's document; a missing file is an empty one.
async fn read_contents(path: &Path) -> anyhow::Result<Vec<u8>> {
    match tokio::fs::read(path).await {
        Ok(contents) => Ok(contents),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(anyhow::Error::new(error).context(format!(
            "failed to read user state file '{}'",
            path.display()
        ))),
    }
}

/// `<data_dir>/users/<name>`, the directory of one user's personal files (UI state,
/// editor buffers, account, managed devices, vault, SSH keys, and access tokens).
///
/// All-lowercase login names from the portable allowlist are used as they are. Any name
/// containing uppercase letters or characters outside the allowlist becomes `~` and its
/// SHA-256 so distinct usernames such as `Alice` and `alice` never collide on
/// case-insensitive filesystems (default macOS APFS), `~` is outside the allowlist so a
/// hashed name can never take another user's directory, and no name can leave `users/`.
pub(crate) fn user_directory(
    paths: &redoor_core::paths::AppPaths,
    name: &str,
) -> anyhow::Result<PathBuf> {
    let component = match redoor_core::config::parse_server_username(name, "user name") {
        Ok(valid) if !valid.bytes().any(|byte| byte.is_ascii_uppercase()) => valid,
        _ => {
            let digest = Sha256::digest(name.as_bytes());
            let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
            format!("~{hex}")
        }
    };
    Ok(paths.data_dir()?.join(USERS_DIRECTORY).join(component))
}

/// Creates a user's private directory (and `users/`), so every per-user file shares one
/// owner check and mode instead of each writer repeating it.
pub(crate) async fn prepare_user_directory(
    paths: &redoor_core::paths::AppPaths,
    name: &str,
) -> anyhow::Result<PathBuf> {
    let directory = user_directory(paths, name)?;
    tokio::fs::create_dir_all(&directory).await?;
    #[cfg(unix)]
    {
        let users = directory
            .parent()
            .expect("user directories live under users/");
        ensure_private_directory(users).await?;
        ensure_private_directory(&directory).await?;
    }
    Ok(directory)
}

/// Creates the data directory that holds the shared account files (the vault) before one
/// of them is first written. The files themselves are written 0600, so the data
/// directory's own mode is left to the operator.
pub(crate) async fn prepare_data_directory(
    paths: &redoor_core::paths::AppPaths,
) -> anyhow::Result<PathBuf> {
    let directory = paths.data_dir()?;
    tokio::fs::create_dir_all(&directory).await?;
    Ok(directory)
}

/// Replaces `path` through `temporary_path` in the same directory, so a crash or a
/// concurrent reader never sees a truncated file.
pub(crate) async fn write_private_file_atomically(
    temporary_path: &Path,
    path: &Path,
    contents: &[u8],
) -> anyhow::Result<()> {
    write_private_file(temporary_path, contents).await?;
    tokio::fs::rename(temporary_path, path).await?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).await?;
    }
    Ok(())
}

/// Writes bytes with mode 0600 so other local users cannot read anyone's preferences.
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

/// Ensures a private directory (`users/`, a user's directory, its editor buffers) is owned
/// by this process user and mode 0700.
#[cfg(unix)]
pub(super) async fn ensure_private_directory(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).await?;
    let metadata = tokio::fs::metadata(path).await?;
    let mode = metadata.mode() & 0o777;
    if mode != 0o700 {
        anyhow::bail!(
            "user state directory '{}' must be mode 0700, found {:o}",
            path.display(),
            mode
        );
    }
    let uid = nix::unistd::Uid::current().as_raw();
    if metadata.uid() != uid {
        anyhow::bail!(
            "user state directory '{}' must be owned by uid {}, found {}",
            path.display(),
            uid,
            metadata.uid()
        );
    }
    Ok(())
}

/// Disk failures stay 500 so clients can retry without treating them as auth or validation errors.
fn state_io_error(error: anyhow::Error) -> axum::response::Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(ErrorResponse {
            code: None,
            error: error.to_string(),
        }),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Allowlisted names are their own directory, and any other name gets a hashed one that
    /// cannot collide with them or leave `users/`.
    #[test]
    fn user_directories_stay_inside_users() {
        let paths = redoor_core::paths::AppPaths::for_home("redoor-test", Path::new("/home/t"));
        let users = Path::new("/home/t/.local/share/redoor-test/users");
        // A config login name is used as is, so the directory is recognisable.
        assert_eq!(
            user_directory(&paths, "alice").unwrap(),
            users.join("alice")
        );
        for name in ["alice@example.org", "../alice", "a/b", ".."] {
            let directory = user_directory(&paths, name).unwrap();
            // Every other name stays one hashed component inside `users/`.
            assert_eq!(directory.parent(), Some(users), "{name}");
            assert!(
                directory
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with('~') && name.len() == 65),
                "{name}"
            );
        }
        // Different names never share a directory, even differing only in ASCII case on
        // case-insensitive filesystems (default macOS APFS).
        assert_ne!(
            user_directory(&paths, "a@example.org").unwrap(),
            user_directory(&paths, "b@example.org").unwrap()
        );
        let lower = user_directory(&paths, "alice")
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        let upper = user_directory(&paths, "Alice")
            .unwrap()
            .to_string_lossy()
            .to_ascii_lowercase();
        assert_ne!(lower, upper);
    }

    /// `state.json` is written pretty-printed with a trailing newline so it is readable in an editor.
    #[tokio::test]
    async fn user_state_is_pretty_printed() {
        let directory = redoor_core::test_support::TempDir::create();
        let value = serde_json::json!({
            "theme": "dark",
            "languageServers": [{"id": "gopls", "command": ["gopls"]}]
        });
        let written = UserStateLock::default()
            .lock()
            .await
            .write_user_state(directory.path(), &value)
            .await
            .unwrap();
        let raw = tokio::fs::read_to_string(directory.path().join(USER_STATE_FILE))
            .await
            .unwrap();
        // Multiple lines and indentation make the file readable when opened via the UI link.
        assert!(raw.contains("\n  \""));
        assert!(raw.ends_with('\n'));
        // Pretty-printing must round-trip the exact JSON document.
        let read = read_user_state(&directory.path().join(USER_STATE_FILE))
            .await
            .unwrap();
        assert_eq!(read.state, value);
        // A window that saved may save again without reading first.
        assert_eq!(read.revision, written);
    }
}
