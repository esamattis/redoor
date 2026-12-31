//! The file that keeps a server's or an agent's identity key across restarts and upgrades.

use crate::atomic_rename::AtomicRenameOutcome;
use crate::private_file;
use anyhow::{Context, Result, bail};
use redoor_protocol::wire::identity_key::{IdentityKey, KEY_BYTES};
use std::path::{Path, PathBuf};

/// Whose key a file holds. A server and a standalone agent of one account share a data
/// directory, so each role has a file name of its own.
#[derive(Clone, Copy, Debug)]
pub enum IdentityRole {
    /// The server; agents pin its key.
    Server,
    /// An agent; the server's users approve its key.
    Agent,
}

impl IdentityRole {
    /// File name inside the data directory.
    fn file_name(self) -> &'static str {
        match self {
            Self::Server => "server-identity-key",
            Self::Agent => "agent-identity-key",
        }
    }

    /// What an operator can do about a damaged file. It is never replaced silently, because a
    /// new key turns the process into a stranger for everyone who knew the old one.
    fn recovery(self) -> &'static str {
        match self {
            Self::Server => {
                "restore it from a backup; if you delete it, the server gets a new identity and every standalone agent and relay refuses it until you run `redoor agent forget-server` there"
            }
            Self::Agent => {
                "delete it to give this agent a new key, which must be approved in the web UI again"
            }
        }
    }
}

/// Reads the key of `role` in `data_dir`, creating it on the first start.
pub async fn load_or_create(data_dir: &Path, role: IdentityRole) -> Result<IdentityKey> {
    let path = data_dir.join(role.file_name());
    if let Some(key) = load(&path, role).await? {
        return Ok(key);
    }
    let mut seed = [0; KEY_BYTES];
    getrandom::fill(&mut seed)
        .map_err(|error| anyhow::anyhow!("Failed to read OS randomness: {error}"))?;
    let contents = format!("{}\n", IdentityKey::encode_seed(&seed));
    let outcome = private_file::create(&path, &contents)
        .await
        .with_context(|| format!("Failed to store identity key '{}'", path.display()))?;
    match outcome {
        AtomicRenameOutcome::Renamed => Ok(IdentityKey::from_seed(&seed)),
        // Another process with the same data directory won the race; both must use its key.
        AtomicRenameOutcome::DestinationExists => load(&path, role)
            .await?
            .with_context(|| format!("Identity key '{}' vanished", path.display())),
        outcome => bail!(
            "Failed to store identity key '{}': {outcome:?}",
            path.display()
        ),
    }
}

/// Reads the key at `path`; `None` when the file does not exist yet.
async fn load(path: &PathBuf, role: IdentityRole) -> Result<Option<IdentityKey>> {
    let content = match tokio::fs::read_to_string(path).await {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error)
                .with_context(|| format!("Failed to read identity key '{}'", path.display()));
        }
    };
    // The content is a secret, so the error names only the file.
    let key = IdentityKey::parse_seed(content.trim_end()).with_context(|| {
        format!(
            "Identity key '{}' is corrupt; {}",
            path.display(),
            role.recovery()
        )
    })?;
    Ok(Some(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TempDir;

    /// The key must survive restarts, stay private and differ between the roles that share a
    /// data directory.
    #[tokio::test]
    async fn key_is_created_once_and_private() {
        let directory = TempDir::create();
        let data_dir = directory.path().join("data");
        let first = load_or_create(&data_dir, IdentityRole::Server)
            .await
            .unwrap();
        let second = load_or_create(&data_dir, IdentityRole::Server)
            .await
            .unwrap();
        // A restart keeps the identity agents have pinned.
        assert_eq!(first.public_key(), second.public_key());
        let agent = load_or_create(&data_dir, IdentityRole::Agent)
            .await
            .unwrap();
        // An agent next to the server must not hold the server's key.
        assert_ne!(first.public_key(), agent.public_key());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = data_dir.join("server-identity-key");
            let mode = std::fs::metadata(path).unwrap().permissions().mode();
            // Other local users could otherwise pose as the server.
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    /// Processes starting together must agree on one key.
    #[tokio::test]
    async fn concurrent_creation_yields_one_key() {
        let directory = TempDir::create();
        let load = || load_or_create(directory.path(), IdentityRole::Agent);
        let (first, second) = tokio::join!(load(), load());
        // The loser of the race adopts the stored key instead of its own.
        assert_eq!(first.unwrap().public_key(), second.unwrap().public_key());
    }

    /// A damaged key stops the process and stays as it is, so it can still be repaired.
    #[tokio::test]
    async fn corrupt_key_is_an_error_and_stays() {
        let directory = TempDir::create();
        let path = directory.path().join("server-identity-key");
        tokio::fs::write(&path, "damaged-secret").await.unwrap();
        let error = load_or_create(directory.path(), IdentityRole::Server)
            .await
            .unwrap_err();
        let message = format!("{error:#}");
        // The operator learns how to recover, but the log never shows the key material.
        assert!(message.contains("restore it from a backup"), "{message}");
        assert!(!message.contains("damaged-secret"), "{message}");
        // Regenerating would make every agent refuse the server.
        assert_eq!(
            tokio::fs::read_to_string(&path).await.unwrap(),
            "damaged-secret"
        );
    }
}
