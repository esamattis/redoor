//! Identity keys of the server-managed devices' daemons, per user.
//!
//! A daemon outlives the server process and connects again on its own, before the server has
//! any session to its device. The server recognizes it by the key the daemon reported over the
//! channel that started it, so the agent token alone is not enough to pose as a managed device.

use crate::http::user_state::{
    prepare_user_directory, user_directory, write_private_file_atomically,
};
use crate::workspaces::AgentKey;
use anyhow::{Context, Result};
use redoor_core::paths::AppPaths;
use redoor_protocol::ids::AgentId;
use redoor_protocol::wire::identity_key::IdentityPublicKey;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::Mutex;

/// File name of a user's managed device keys.
const KEYS_FILE: &str = "managed-agent-keys.json";
/// Schema version of the file.
const DOCUMENT_VERSION: u32 = 1;

/// Persisted `<user_dir>/managed-agent-keys.json` document.
#[derive(Debug, Serialize, Deserialize)]
struct KeysDocument {
    version: u32,
    keys: BTreeMap<AgentId, IdentityPublicKey>,
}

/// Reads and writes the key files.
#[derive(Clone)]
pub(crate) struct ManagedAgentKeys {
    paths: AppPaths,
    /// Serializes read-modify-write updates of devices that start at the same time.
    lock: Arc<Mutex<()>>,
}

impl ManagedAgentKeys {
    /// Creates a store backed by `paths`.
    pub(crate) fn new(paths: AppPaths) -> Self {
        Self {
            paths,
            lock: Arc::default(),
        }
    }

    /// The key the device's daemon last reported, if it ever did.
    pub(crate) async fn get(&self, agent: &AgentKey) -> Result<Option<IdentityPublicKey>> {
        Ok(self.read(agent.owner()).await?.remove(&agent.id))
    }

    /// Stores the key the device's daemon reported.
    pub(crate) async fn set(&self, agent: &AgentKey, key: IdentityPublicKey) -> Result<()> {
        self.update(agent, Some(key)).await
    }

    /// Drops the key of a deleted or changed device.
    pub(crate) async fn forget(&self, agent: &AgentKey) -> Result<()> {
        self.update(agent, None).await
    }

    /// Replaces or removes one key, writing only when something changes.
    async fn update(&self, agent: &AgentKey, key: Option<IdentityPublicKey>) -> Result<()> {
        let _guard = self.lock.lock().await;
        let mut keys = self.read(agent.owner()).await?;
        let previous = match key {
            Some(key) => keys.insert(agent.id.clone(), key),
            None => keys.remove(&agent.id),
        };
        if previous == key {
            return Ok(());
        }
        let document = KeysDocument {
            version: DOCUMENT_VERSION,
            keys,
        };
        let directory = prepare_user_directory(&self.paths, agent.owner()).await?;
        let path = directory.join(KEYS_FILE);
        write_private_file_atomically(
            &directory.join(".managed-agent-keys.json.tmp"),
            &path,
            &serde_json::to_vec_pretty(&document)?,
        )
        .await
        .with_context(|| format!("Failed to write '{}'", path.display()))
    }

    /// Reads one user's keys; a missing file means none.
    async fn read(&self, owner: &str) -> Result<BTreeMap<AgentId, IdentityPublicKey>> {
        let path = user_directory(&self.paths, owner)?.join(KEYS_FILE);
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(BTreeMap::new());
            }
            Err(error) => {
                return Err(error).with_context(|| format!("Failed to read '{}'", path.display()));
            }
        };
        let document: KeysDocument = serde_json::from_slice(&bytes)
            .with_context(|| format!("Failed to parse '{}'", path.display()))?;
        anyhow::ensure!(
            document.version == DOCUMENT_VERSION,
            "Unsupported version {} in '{}'",
            document.version,
            path.display()
        );
        Ok(document.keys)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_protocol::wire::identity_key::IdentityKey;

    /// Keys survive a restart, are separate per user and device, and go with the device.
    #[tokio::test]
    async fn keys_are_kept_per_owner_and_device() {
        let directory = redoor_core::test_support::TempDir::create();
        let paths = AppPaths::for_home("redoor-test", directory.path());
        let store = ManagedAgentKeys::new(paths.clone());
        let key = IdentityKey::from_seed(&[1; 32]).public_key();
        let device = AgentKey::new("alice", AgentId::generate());
        let other = AgentKey::new("alice", AgentId::generate());
        // An unknown device has no key anyone could match.
        assert_eq!(store.get(&device).await.unwrap(), None);
        store.set(&device, key).await.unwrap();
        store.set(&other, key).await.unwrap();
        let store = ManagedAgentKeys::new(paths);
        // The next server process recognizes the daemon that kept running.
        assert_eq!(store.get(&device).await.unwrap(), Some(key));
        // The same id in another user's workspace is another device.
        let foreign = AgentKey::new("bob", device.id.clone());
        assert_eq!(store.get(&foreign).await.unwrap(), None);
        store.forget(&device).await.unwrap();
        assert_eq!(store.get(&device).await.unwrap(), None);
        // Deleting one device keeps the others.
        assert_eq!(store.get(&other).await.unwrap(), Some(key));
    }
}
