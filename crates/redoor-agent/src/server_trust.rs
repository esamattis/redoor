//! Which server key this agent accepts.
//!
//! The agent token proves only that the server knows the token, which a thief with a leaked
//! token does too. The agent therefore also checks the server's identity key: against the
//! configured fingerprint when there is one, otherwise against the key of the server that first
//! accepted it. Only something on this machine can change what is trusted, never a server.

use crate::connection::ConnectError;
use anyhow::{Context, Result};
use redoor_core::log;
use redoor_protocol::wire::identity_key::{Fingerprint, IdentityPublicKey};
use redoor_protocol::wire::log::Level;
use std::path::{Path, PathBuf};

/// File name of the pinned server fingerprint inside the agent's data directory.
const PIN_FILE_NAME: &str = "pinned-server";

/// The trust decision of one agent process.
#[derive(Clone, Debug)]
pub(crate) struct ServerTrust {
    /// Fingerprint from the config, the command line or a managed daemon's launch payload.
    /// When set, it alone decides, also on the first connection.
    expected: Option<Fingerprint>,
    /// The pin file; absent for managed daemons, whose payload always names the server.
    pin: Option<PathBuf>,
}

impl ServerTrust {
    /// Trusts `expected`, or else the pin in `data_dir`.
    pub(crate) fn new(expected: Option<Fingerprint>, data_dir: Option<&Path>) -> Self {
        Self {
            expected,
            pin: data_dir.map(|data_dir| data_dir.join(PIN_FILE_NAME)),
        }
    }

    /// Refuses a server whose key is not the trusted one. The caller has already verified that
    /// the server holds `presented`.
    ///
    /// The pin is read on every connection, so `redoor agent forget-server` works while the
    /// agent runs.
    pub(crate) async fn check(&self, presented: &IdentityPublicKey) -> Result<(), ConnectError> {
        let (expected, fix) = match (&self.expected, &self.pin) {
            (Some(expected), _) => (
                Some(expected.clone()),
                "if this server is the right one, correct the configured server_fingerprint"
                    .to_string(),
            ),
            (None, Some(path)) => (
                read_pin(path).await.map_err(ConnectError::ServerPin)?,
                format!(
                    "if the server got a new identity on purpose, run `redoor agent forget-server` on this machine (it deletes '{}')",
                    path.display()
                ),
            ),
            (None, None) => (None, String::new()),
        };
        let presented = presented.fingerprint();
        match expected {
            Some(expected) if expected != presented => Err(ConnectError::ServerChanged {
                expected,
                presented,
                fix,
            }),
            _ => Ok(()),
        }
    }

    /// Remembers the server that accepted this agent.
    ///
    /// A configured fingerprint is pinned too, so removing it from the config later does not
    /// make the agent trust just any server. A failed write is only logged: refusing to work
    /// would lock the user out of a device whose disk is full.
    pub(crate) async fn remember(&self, accepted: &IdentityPublicKey) {
        let Some(path) = &self.pin else {
            return;
        };
        let accepted = accepted.fingerprint();
        if matches!(read_pin(path).await, Ok(Some(pinned)) if pinned == accepted) {
            return;
        }
        match redoor_core::private_file::replace(path, &format!("{accepted}\n")).await {
            Ok(()) => log!(
                Level::Info,
                "Pinned the server's identity key: fingerprint={}, path={}",
                accepted,
                path.display()
            ),
            Err(error) => redoor_core::log_failure!(
                Level::Error,
                "Failed to pin the server's identity key; the next connection accepts any server that knows the agent token: path={}, error={}",
                path.display(),
                error
            ),
        }
    }
}

/// Reads the pinned fingerprint; `None` before the first accepted connection. A damaged pin is
/// an error, because ignoring it would trust any server.
async fn read_pin(path: &Path) -> Result<Option<Fingerprint>> {
    let content = match tokio::fs::read_to_string(path).await {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error)
                .with_context(|| format!("failed to read the pinned server '{}'", path.display()));
        }
    };
    content.trim().parse().map(Some).map_err(|error: String| {
        anyhow::anyhow!(
            "the pinned server file '{}' is damaged ({error}); run `redoor agent forget-server` to trust the next server",
            path.display()
        )
    })
}

/// Deletes the pin, so the next server that accepts the agent is trusted. Returns the deleted
/// file, or `None` when no server was pinned.
pub(crate) async fn forget(data_dir: &Path) -> Result<Option<PathBuf>> {
    let path = data_dir.join(PIN_FILE_NAME);
    match tokio::fs::remove_file(&path).await {
        Ok(()) => Ok(Some(path)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("Failed to delete '{}'", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_core::test_support::TempDir;
    use redoor_protocol::wire::identity_key::IdentityKey;

    /// A deterministic server key per number.
    fn server(number: u8) -> IdentityPublicKey {
        IdentityKey::from_seed(&[number; 32]).public_key()
    }

    /// The first accepted server is pinned, and only a local command can undo that.
    #[tokio::test]
    async fn first_accepted_server_is_pinned_until_forgotten() {
        let directory = TempDir::create();
        let trust = ServerTrust::new(None, Some(directory.path()));
        // Nothing is known yet, and merely checking a server must not pin it.
        trust.check(&server(1)).await.unwrap();
        trust.check(&server(2)).await.unwrap();
        trust.remember(&server(1)).await;
        trust.check(&server(1)).await.unwrap();
        let error = trust.check(&server(2)).await.unwrap_err();
        // Retrying soon cannot help, so the agent slows down.
        assert!(error.needs_operator());
        let message = error.to_string();
        // Both fingerprints and the fix are in the one line an operator sees.
        for expected in [
            server(1).fingerprint().as_str(),
            server(2).fingerprint().as_str(),
            "forget-server",
        ] {
            assert!(message.contains(expected), "{message}");
        }
        assert!(forget(directory.path()).await.unwrap().is_some());
        // The same running agent accepts the new server after the command.
        trust.check(&server(2)).await.unwrap();
        // Forgetting twice is harmless.
        assert!(forget(directory.path()).await.unwrap().is_none());
    }

    /// A configured fingerprint is checked on the first connection and overrules the pin.
    #[tokio::test]
    async fn configured_fingerprint_decides_alone() {
        let directory = TempDir::create();
        ServerTrust::new(None, Some(directory.path()))
            .remember(&server(1))
            .await;
        let trust = ServerTrust::new(Some(server(2).fingerprint()), Some(directory.path()));
        // Correcting the config is enough to move to another server.
        trust.check(&server(2)).await.unwrap();
        let message = trust.check(&server(1)).await.unwrap_err().to_string();
        assert!(message.contains("server_fingerprint"), "{message}");
        // Without a pin file, as in a managed daemon, the payload's key still decides.
        let managed = ServerTrust::new(Some(server(2).fingerprint()), None);
        assert!(managed.check(&server(1)).await.is_err());
    }

    /// A damaged pin refuses every server instead of silently trusting any.
    #[tokio::test]
    async fn damaged_pin_refuses_the_server() {
        let directory = TempDir::create();
        tokio::fs::write(directory.path().join(PIN_FILE_NAME), "?")
            .await
            .unwrap();
        let error = ServerTrust::new(None, Some(directory.path()))
            .check(&server(1))
            .await
            .unwrap_err();
        assert!(error.needs_operator());
        // The operator learns how to recover.
        assert!(error.to_string().contains("forget-server"), "{error}");
    }
}
