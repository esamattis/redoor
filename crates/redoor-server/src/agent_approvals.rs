//! Which agents each user has approved, and which are waiting for a decision.
//!
//! Every user has one agent token, which all of their agents share, so it can leak. An agent
//! the server did not start itself is therefore only let in with a key a user approved for its
//! device id. This module is consulted before the router, the inventory or the duplicate-id
//! detection hear of an agent, so a stranger with the token cannot disturb a real device.
//! Server-managed devices are not handled here: their keys come from the server's own channel
//! to the device (see [`crate::managed_agent_keys`]).

use crate::actors::router::{RouterHandle, RouterMsg};
use crate::http::client_address::ClientAddress;
use crate::http::user_state::{
    prepare_user_directory, user_directory, write_private_file_atomically,
};
use crate::workspaces::AgentKey;
use anyhow::{Context, Result};
use redoor_core::log;
use redoor_core::paths::AppPaths;
use redoor_protocol::api::agent_approvals::{
    AgentApprovalsResponse, AgentDecision, AgentKeyDecision, PendingAgent,
};
use redoor_protocol::ids::{AgentId, UnixTimestampMillis};
use redoor_protocol::wire::handshake::RejectReason;
use redoor_protocol::wire::identity_key::IdentityPublicKey;
use redoor_protocol::wire::log::Level;
use redoor_protocol::wire::registration::AgentIdentity;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, PoisonError};
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio::time::{Duration, Instant};

/// File name of a user's decisions.
const APPROVALS_FILE: &str = "agent-approvals.json";
/// Schema version of the file.
const DOCUMENT_VERSION: u32 = 1;
/// Agents one user can have waiting. When it is full new ones are refused instead of replacing
/// older ones, so someone with a leaked token cannot push a real device out of the list.
const MAX_PENDING: usize = 20;
/// How long an agent stays listed after its last attempt. Several times the agent's retry
/// interval, so a waiting agent does not flicker.
const PENDING_LIFETIME: Duration = Duration::from_secs(60);
/// How often agents that stopped asking are looked for.
const EXPIRY_INTERVAL: Duration = Duration::from_secs(5);
/// Longest name or other self-reported text kept, which bounds the memory a stranger can use.
const MAX_CLAIM_CHARS: usize = 128;

/// One stored decision about a key of a device id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct StoredDecision {
    agent_id: AgentId,
    public_key: IdentityPublicKey,
    /// Name the agent last connected or asked with.
    agent_name: String,
    /// Hostname the agent last connected or asked with.
    hostname: String,
    decision: AgentDecision,
    decided_at: UnixTimestampMillis,
}

impl StoredDecision {
    /// See [`approval_id`].
    fn id(&self) -> String {
        approval_id(&self.agent_id, &self.public_key)
    }
}

/// Persisted `<user_dir>/agent-approvals.json` document.
#[derive(Debug, Serialize, Deserialize)]
struct ApprovalsDocument {
    version: u32,
    decisions: Vec<StoredDecision>,
}

/// One agent waiting for a decision, in memory only: it keeps asking, so a restarted server
/// learns of it again within seconds.
struct WaitingAgent {
    public_key: IdentityPublicKey,
    /// What the UI shows, except `approved_fingerprint`, which depends on the decisions.
    shown: PendingAgent,
    /// Monotonic time of the last attempt, for expiry.
    seen_at: Instant,
}

/// Everything known about one user's agents.
#[derive(Default)]
struct OwnerAgents {
    /// `None` until read from disk.
    decisions: Option<Vec<StoredDecision>>,
    /// Oldest first.
    waiting: Vec<WaitingAgent>,
}

impl OwnerAgents {
    /// The decisions, which [`AgentApprovals::lock`] has loaded.
    fn decisions(&self) -> &[StoredDecision] {
        self.decisions.as_deref().unwrap_or_default()
    }

    /// Drops agents that stopped asking; returns whether there were any.
    fn expire(&mut self) -> bool {
        let before = self.waiting.len();
        self.waiting
            .retain(|agent| agent.seen_at.elapsed() < PENDING_LIFETIME);
        self.waiting.len() != before
    }
}

/// Id of one key of one device id, as the API names it: the hex SHA-256 of the device id, a
/// newline and the hex public key.
fn approval_id(agent_id: &AgentId, public_key: &IdentityPublicKey) -> String {
    Sha256::digest(format!("{agent_id}\n{public_key}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Bounds text an unapproved agent claims about itself and removes characters that could make
/// the approval page or a log line show something else than it says.
fn claim(text: &str) -> String {
    crate::watchdog::sanitize_diagnostic_output(text.as_bytes())
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .take(MAX_CLAIM_CHARS)
        .collect()
}

/// An agent asking to be let in, after it proved the token and its key.
pub(crate) struct Candidate<'a> {
    pub(crate) agent: &'a AgentKey,
    pub(crate) public_key: &'a IdentityPublicKey,
    pub(crate) agent_name: &'a str,
    pub(crate) identity: &'a AgentIdentity,
    pub(crate) remote: &'a ClientAddress,
}

/// What an agent that asked to be let in gets.
pub(crate) enum Admission {
    /// Approved. The guard keeps the approval from being removed until the agent is registered,
    /// so a removal always finds the connection it has to end.
    Approved(ApprovalGuard),
    /// Not approved, with the answer for the agent.
    Refused {
        reason: RejectReason,
        message: &'static str,
    },
}

/// Holds one user's decisions still; see [`Admission::Approved`].
pub(crate) struct ApprovalGuard {
    _owner: OwnedMutexGuard<OwnerAgents>,
}

/// Why a decision could not be made.
#[derive(Debug, thiserror::Error)]
pub(crate) enum ApprovalError {
    /// Nothing the request could apply to has this id.
    #[error("This agent is not waiting for approval and has no stored decision")]
    Unknown,
    /// The decisions could not be read or stored; nothing was changed.
    #[error("{0:#}")]
    Storage(#[from] anyhow::Error),
}

/// Every user's decisions and waiting agents.
#[derive(Clone)]
pub(crate) struct AgentApprovals {
    paths: AppPaths,
    router: RouterHandle,
    /// One lock per user, so a slow registration only delays that user's own agents.
    owners: Arc<std::sync::Mutex<HashMap<String, Arc<Mutex<OwnerAgents>>>>>,
}

impl AgentApprovals {
    /// Creates the store; each user's decisions are read when first needed.
    pub(crate) fn new(paths: AppPaths, router: RouterHandle) -> Self {
        Self {
            paths,
            router,
            owners: Arc::default(),
        }
    }

    /// Starts removing agents that stopped asking, so their notification disappears without
    /// anyone opening the page.
    pub(crate) fn spawn_expiry_task(&self) {
        let approvals = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(EXPIRY_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                approvals.expire().await;
            }
        });
    }

    /// Removes agents that stopped asking and tells their users' browsers.
    async fn expire(&self) {
        let owners: Vec<_> = self
            .owners
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .map(|(owner, agents)| (owner.clone(), agents.clone()))
            .collect();
        for (owner, agents) in owners {
            if agents.lock().await.expire() {
                self.notify(&owner).await;
            }
        }
    }

    /// Locks `owner`'s agents, reading the stored decisions the first time.
    ///
    /// An unreadable file is an error every time instead of an empty list, which would forget
    /// denials and overwrite the file on the next decision.
    async fn lock(&self, owner: &str) -> Result<OwnedMutexGuard<OwnerAgents>> {
        let agents = self
            .owners
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entry(owner.to_string())
            .or_default()
            .clone();
        let mut agents = agents.lock_owned().await;
        if agents.decisions.is_none() {
            agents.decisions = Some(self.read(owner).await?);
        }
        Ok(agents)
    }

    /// Reads `owner`'s stored decisions; a missing file means none.
    async fn read(&self, owner: &str) -> Result<Vec<StoredDecision>> {
        let path = user_directory(&self.paths, owner)?.join(APPROVALS_FILE);
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(error).with_context(|| format!("Failed to read '{}'", path.display()));
            }
        };
        let document: ApprovalsDocument = serde_json::from_slice(&bytes)
            .with_context(|| format!("Failed to parse '{}'", path.display()))?;
        anyhow::ensure!(
            document.version == DOCUMENT_VERSION,
            "Unsupported version {} in '{}'",
            document.version,
            path.display()
        );
        Ok(document.decisions)
    }

    /// Stores `decisions` and only then makes them effective, so a decision the user saw
    /// succeed survives a restart.
    async fn store(
        &self,
        owner: &str,
        agents: &mut OwnerAgents,
        decisions: Vec<StoredDecision>,
    ) -> Result<()> {
        let document = ApprovalsDocument {
            version: DOCUMENT_VERSION,
            decisions,
        };
        let directory = prepare_user_directory(&self.paths, owner).await?;
        let path = directory.join(APPROVALS_FILE);
        write_private_file_atomically(
            &directory.join(".agent-approvals.json.tmp"),
            &path,
            &serde_json::to_vec_pretty(&document)?,
        )
        .await
        .with_context(|| format!("Failed to write '{}'", path.display()))?;
        agents.decisions = Some(document.decisions);
        Ok(())
    }

    /// Decides about an agent that wants to register, listing it for its user when nobody has
    /// decided yet.
    pub(crate) async fn admit(&self, candidate: Candidate<'_>) -> Result<Admission> {
        let owner = candidate.agent.owner();
        let mut agents = self.lock(owner).await?;
        let decision = agents.decisions().iter().position(|decision| {
            decision.agent_id == candidate.agent.id && decision.public_key == *candidate.public_key
        });
        let Some(index) = decision else {
            return Ok(self.wait_for_decision(&mut agents, candidate).await);
        };
        if agents.decisions()[index].decision == AgentDecision::Denied {
            return Ok(Admission::Refused {
                reason: RejectReason::Denied,
                message: "This agent was denied in the web UI",
            });
        }
        self.refresh_names(&mut agents, index, &candidate).await;
        Ok(Admission::Approved(ApprovalGuard { _owner: agents }))
    }

    /// Keeps the stored name current, because it is all the UI has while the device is offline.
    async fn refresh_names(
        &self,
        agents: &mut OwnerAgents,
        index: usize,
        candidate: &Candidate<'_>,
    ) {
        let mut decisions = agents.decisions().to_vec();
        let stored = &mut decisions[index];
        let agent_name = claim(candidate.agent_name);
        let hostname = claim(&candidate.identity.hostname);
        if stored.agent_name == agent_name && stored.hostname == hostname {
            return;
        }
        stored.agent_name = agent_name;
        stored.hostname = hostname;
        let owner = candidate.agent.owner();
        match self.store(owner, agents, decisions).await {
            Ok(()) => self.notify(owner).await,
            // The names are only labels; they must not keep an approved device offline.
            Err(error) => redoor_core::log_failure!(
                Level::Warning,
                "Failed to update the name of an approved agent: agent={}, error={:#}",
                candidate.agent,
                error
            ),
        }
    }

    /// Lists `candidate` as waiting, or refreshes its entry when it already is.
    async fn wait_for_decision(
        &self,
        agents: &mut OwnerAgents,
        candidate: Candidate<'_>,
    ) -> Admission {
        let id = approval_id(&candidate.agent.id, candidate.public_key);
        let now = UnixTimestampMillis::now();
        let known = agents.waiting.iter().position(|agent| agent.shown.id == id);
        if known.is_none() && agents.waiting.len() >= MAX_PENDING {
            log!(
                Level::Warning,
                "Too many agents wait for approval; refusing another one: agent={}, remote={}",
                candidate.agent,
                candidate.remote
            );
            return Admission::Refused {
                reason: RejectReason::PendingApproval,
                message: "Too many agents are waiting for approval in the web UI; decide about those first",
            };
        }
        let identity = candidate.identity;
        let entry = WaitingAgent {
            public_key: *candidate.public_key,
            shown: PendingAgent {
                id,
                agent_id: candidate.agent.id.clone(),
                agent_name: claim(candidate.agent_name),
                hostname: claim(&identity.hostname),
                username: claim(&identity.username),
                os: claim(&identity.os),
                arch: claim(&identity.arch),
                version: claim(&identity.binary.version),
                fingerprint: candidate.public_key.fingerprint().to_string(),
                // The IP only: every attempt comes from a new port.
                remote_address: candidate.remote.peer.ip().to_string(),
                forwarded_for: candidate.remote.forwarded_for.clone(),
                first_seen: known.map_or(now, |index| agents.waiting[index].shown.first_seen),
                last_seen: now,
                approved_fingerprint: None,
            },
            seen_at: Instant::now(),
        };
        match known {
            Some(index) => agents.waiting[index] = entry,
            None => {
                log!(
                    Level::Warning,
                    "Agent waits for approval in the web UI: agent={}, agent_name={}, fingerprint={}, remote={}",
                    candidate.agent,
                    entry.shown.agent_name,
                    entry.shown.fingerprint,
                    candidate.remote
                );
                agents.waiting.push(entry);
                self.notify(candidate.agent.owner()).await;
            }
        }
        Admission::Refused {
            reason: RejectReason::PendingApproval,
            message: "This agent waits for approval in the web UI",
        }
    }

    /// Everything the UI shows about `owner`'s agent keys.
    pub(crate) async fn list(&self, owner: &str) -> Result<AgentApprovalsResponse> {
        let agents = self.lock(owner).await?;
        let approved_fingerprint = |waiting: &WaitingAgent| {
            agents
                .decisions()
                .iter()
                .find(|stored| {
                    stored.agent_id == waiting.shown.agent_id
                        && stored.decision == AgentDecision::Approved
                })
                .map(|stored| stored.public_key.fingerprint().to_string())
        };
        Ok(AgentApprovalsResponse {
            pending: agents
                .waiting
                .iter()
                .map(|waiting| PendingAgent {
                    approved_fingerprint: approved_fingerprint(waiting),
                    ..waiting.shown.clone()
                })
                .collect(),
            decisions: agents
                .decisions()
                .iter()
                .map(|stored| AgentKeyDecision {
                    id: stored.id(),
                    agent_id: stored.agent_id.clone(),
                    agent_name: stored.agent_name.clone(),
                    hostname: stored.hostname.clone(),
                    fingerprint: stored.public_key.fingerprint().to_string(),
                    decision: stored.decision,
                    decided_at: stored.decided_at,
                })
                .collect(),
        })
    }

    /// Approves a waiting or denied agent. A device has one approved key, so another key
    /// approved for the same id is dropped and its connection ended.
    pub(crate) async fn approve(&self, owner: &str, id: &str) -> Result<(), ApprovalError> {
        let mut agents = self.lock(owner).await?;
        let denied = agents
            .decisions()
            .iter()
            .find(|stored| stored.decision == AgentDecision::Denied && stored.id() == id)
            .cloned();
        let approved = Self::decide(&agents, id, AgentDecision::Approved)
            .or(denied.map(|denied| StoredDecision {
                decision: AgentDecision::Approved,
                decided_at: UnixTimestampMillis::now(),
                ..denied
            }))
            .ok_or(ApprovalError::Unknown)?;
        let (replaced, mut kept): (Vec<_>, Vec<_>) =
            agents.decisions().iter().cloned().partition(|stored| {
                stored.agent_id == approved.agent_id
                    && (stored.decision == AgentDecision::Approved
                        || stored.public_key == approved.public_key)
            });
        kept.push(approved.clone());
        self.store(owner, &mut agents, kept).await?;
        agents.waiting.retain(|waiting| waiting.shown.id != id);
        Self::log_decision(owner, &approved);
        for old in replaced
            .iter()
            .filter(|old| old.public_key != approved.public_key)
        {
            self.disconnect(
                owner,
                old,
                RejectReason::PendingApproval,
                "Another key was approved for this device",
            )
            .await;
        }
        self.notify(owner).await;
        Ok(())
    }

    /// Remembers that a waiting agent is not wanted, so its retries do not ask again.
    pub(crate) async fn deny(&self, owner: &str, id: &str) -> Result<(), ApprovalError> {
        let mut agents = self.lock(owner).await?;
        let denied =
            Self::decide(&agents, id, AgentDecision::Denied).ok_or(ApprovalError::Unknown)?;
        let mut decisions = agents.decisions().to_vec();
        decisions.push(denied.clone());
        self.store(owner, &mut agents, decisions).await?;
        agents.waiting.retain(|waiting| waiting.shown.id != id);
        Self::log_decision(owner, &denied);
        self.disconnect(
            owner,
            &denied,
            RejectReason::Denied,
            "This agent was denied in the web UI",
        )
        .await;
        self.notify(owner).await;
        Ok(())
    }

    /// Forgets a decision and ends the connection it allowed; the agent then asks again.
    pub(crate) async fn remove(&self, owner: &str, id: &str) -> Result<(), ApprovalError> {
        let mut agents = self.lock(owner).await?;
        let (removed, kept): (Vec<_>, Vec<_>) = agents
            .decisions()
            .iter()
            .cloned()
            .partition(|stored| stored.id() == id);
        let removed = removed.first().ok_or(ApprovalError::Unknown)?;
        self.store(owner, &mut agents, kept).await?;
        log!(
            Level::Info,
            "Removed the decision about an agent: owner={}, agent_id={}, decision={:?}, fingerprint={}",
            owner,
            removed.agent_id,
            removed.decision,
            removed.public_key.fingerprint()
        );
        self.disconnect(
            owner,
            removed,
            RejectReason::PendingApproval,
            "The approval of this agent was removed in the web UI",
        )
        .await;
        self.notify(owner).await;
        Ok(())
    }

    /// The decision about the waiting agent `id`, if it still waits.
    fn decide(agents: &OwnerAgents, id: &str, decision: AgentDecision) -> Option<StoredDecision> {
        let waiting = agents
            .waiting
            .iter()
            .find(|waiting| waiting.shown.id == id)?;
        Some(StoredDecision {
            agent_id: waiting.shown.agent_id.clone(),
            public_key: waiting.public_key,
            agent_name: waiting.shown.agent_name.clone(),
            hostname: waiting.shown.hostname.clone(),
            decision,
            decided_at: UnixTimestampMillis::now(),
        })
    }

    /// Records who may connect from now on.
    fn log_decision(owner: &str, stored: &StoredDecision) {
        log!(
            Level::Info,
            "Decided about an agent: owner={}, agent_id={}, agent_name={}, decision={:?}, fingerprint={}",
            owner,
            stored.agent_id,
            stored.agent_name,
            stored.decision,
            stored.public_key.fingerprint()
        );
    }

    /// Ends the device's live connection if it uses the key of `stored`. Called with the
    /// owner's lock held, so no registration of that key can slip in behind it.
    async fn disconnect(
        &self,
        owner: &str,
        stored: &StoredDecision,
        reason: RejectReason,
        message: &'static str,
    ) {
        let _ = self
            .router
            .send_async(RouterMsg::RefuseAgentKey {
                agent_id: AgentKey::new(owner, stored.agent_id.clone()),
                public_key: stored.public_key,
                reason,
                message,
            })
            .await;
    }

    /// Tells `owner`'s browsers to fetch the list again.
    async fn notify(&self, owner: &str) {
        let _ = self
            .router
            .send_async(RouterMsg::AgentApprovalsChanged {
                owner: owner.to_string(),
            })
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actors::router::RouterEnvelope;
    use redoor_core::test_support::TempDir;
    use redoor_protocol::wire::identity_key::IdentityKey;
    use tokio::sync::mpsc;

    /// A store over a temporary directory whose router messages the test can read.
    struct Fixture {
        directory: TempDir,
        approvals: AgentApprovals,
        router: mpsc::Receiver<RouterEnvelope>,
    }

    impl Fixture {
        /// Creates an empty store.
        fn new() -> Self {
            let directory = TempDir::create();
            let (sender, router) = mpsc::channel(256);
            Self {
                approvals: Self::store_in(&directory, sender),
                directory,
                router,
            }
        }

        /// A store over `directory`, as a server process would open it.
        fn store_in(directory: &TempDir, sender: mpsc::Sender<RouterEnvelope>) -> AgentApprovals {
            AgentApprovals::new(
                AppPaths::for_home("redoor-test", directory.path()),
                RouterHandle::new(sender),
            )
        }

        /// The same data directory after a server restart.
        fn restarted(&self) -> AgentApprovals {
            Self::store_in(&self.directory, mpsc::channel(256).0)
        }

        /// How many change events and refused connections were sent to the router since the
        /// last call.
        fn drain(&mut self) -> (usize, Vec<(AgentId, IdentityPublicKey, RejectReason)>) {
            let mut events = 0;
            let mut refused = Vec::new();
            while let Ok(envelope) = self.router.try_recv() {
                match envelope.message {
                    RouterMsg::AgentApprovalsChanged { .. } => events += 1,
                    RouterMsg::RefuseAgentKey {
                        agent_id,
                        public_key,
                        reason,
                        ..
                    } => refused.push((agent_id.id, public_key, reason)),
                    _ => panic!("unexpected router message"),
                }
            }
            (events, refused)
        }
    }

    /// A deterministic agent key per number.
    fn key(number: u8) -> IdentityPublicKey {
        IdentityKey::from_seed(&[number; 32]).public_key()
    }

    /// Asks for `agent_id` with `public_key`; `None` means the agent was let in.
    async fn ask(
        approvals: &AgentApprovals,
        owner: &str,
        agent_id: &AgentId,
        public_key: IdentityPublicKey,
    ) -> Option<RejectReason> {
        let candidate = Candidate {
            agent: &AgentKey::new(owner, agent_id.clone()),
            public_key: &public_key,
            agent_name: &format!("laptop\u{202e}\n{}", "x".repeat(10_000)),
            identity: &AgentIdentity {
                os: "linux".to_string(),
                arch: "x86_64".to_string(),
                hostname: format!("host\u{202e}{}", "x".repeat(10_000)),
                username: "user".to_string(),
                default_directory: "/".to_string(),
                binary: redoor_core::identity::current_binary_identity(),
                uid: 1000,
                is_root: false,
            },
            remote: &ClientAddress {
                peer: "203.0.113.5:4000".parse().unwrap(),
                forwarded_for: None,
            },
        };
        match approvals.admit(candidate).await.unwrap() {
            Admission::Approved(_) => None,
            Admission::Refused { reason, .. } => Some(reason),
        }
    }

    /// An agent waits until a user approves exactly its key, and the approval survives a
    /// restart.
    #[tokio::test]
    async fn approval_is_per_key_owner_and_survives_a_restart() {
        let mut fixture = Fixture::new();
        let approvals = fixture.approvals.clone();
        let id = AgentId::generate();
        assert_eq!(
            ask(&approvals, "alice", &id, key(1)).await,
            Some(RejectReason::PendingApproval)
        );
        ask(&approvals, "alice", &id, key(1)).await;
        // Retries refresh the entry without telling every browser each time.
        assert_eq!(fixture.drain().0, 1);
        let pending = approvals.list("alice").await.unwrap().pending;
        assert_eq!(pending.len(), 1);
        // Claims are bounded and cannot reorder the text shown next to them.
        for claimed in [&pending[0].agent_name, &pending[0].hostname] {
            assert_eq!(claimed.chars().count(), MAX_CLAIM_CHARS);
            assert!(!claimed.contains(['\u{202e}', '\n']));
        }

        // Another user can neither see nor decide about alice's agent.
        assert!(approvals.list("bob").await.unwrap().pending.is_empty());
        assert!(matches!(
            approvals.approve("bob", &pending[0].id).await,
            Err(ApprovalError::Unknown)
        ));
        approvals.approve("alice", &pending[0].id).await.unwrap();
        assert_eq!(ask(&approvals, "alice", &id, key(1)).await, None);
        // The approval is the user's own; the same agent under another account asks there.
        assert!(ask(&approvals, "bob", &id, key(1)).await.is_some());
        // Approving twice has nothing left to approve.
        assert!(matches!(
            approvals.approve("alice", &pending[0].id).await,
            Err(ApprovalError::Unknown)
        ));
        assert_eq!(ask(&fixture.restarted(), "alice", &id, key(1)).await, None);
    }

    /// A key that is not the device's approved one is reported as such, and approving it
    /// replaces the old key and ends its connection.
    #[tokio::test]
    async fn approving_a_new_key_replaces_the_old_one() {
        let mut fixture = Fixture::new();
        let approvals = fixture.approvals.clone();
        let id = AgentId::generate();
        ask(&approvals, "alice", &id, key(1)).await;
        approvals
            .approve("alice", &approval_id(&id, &key(1)))
            .await
            .unwrap();
        assert_eq!(
            ask(&approvals, "alice", &id, key(2)).await,
            Some(RejectReason::PendingApproval)
        );
        // The device with the approved key is not affected by the other one asking.
        assert!(fixture.drain().1.is_empty());
        assert_eq!(ask(&approvals, "alice", &id, key(1)).await, None);
        let pending = approvals.list("alice").await.unwrap().pending;
        // The UI can warn that this is not the machine the user approved.
        assert_eq!(
            pending[0].approved_fingerprint.as_deref(),
            Some(key(1).fingerprint().as_str())
        );
        approvals.approve("alice", &pending[0].id).await.unwrap();
        // Only the connection of the replaced key is ended.
        assert_eq!(
            fixture.drain().1,
            [(id.clone(), key(1), RejectReason::PendingApproval)]
        );
        assert_eq!(ask(&approvals, "alice", &id, key(2)).await, None);
        assert!(ask(&approvals, "alice", &id, key(1)).await.is_some());
    }

    /// A denial is remembered across restarts, can be turned into an approval, and removing
    /// a decision makes the agent ask again.
    #[tokio::test]
    async fn denial_is_remembered_until_changed() {
        let mut fixture = Fixture::new();
        let approvals = fixture.approvals.clone();
        let id = AgentId::generate();
        let approval = approval_id(&id, &key(1));
        // There is nothing to deny or remove yet.
        assert!(approvals.deny("alice", &approval).await.is_err());
        assert!(approvals.remove("alice", &approval).await.is_err());
        ask(&approvals, "alice", &id, key(1)).await;
        approvals.deny("alice", &approval).await.unwrap();
        for store in [&approvals, &fixture.restarted()] {
            assert_eq!(
                ask(store, "alice", &id, key(1)).await,
                Some(RejectReason::Denied)
            );
            // A denied agent keeps retrying, which must not bring the question back.
            assert!(store.list("alice").await.unwrap().pending.is_empty());
        }
        approvals.approve("alice", &approval).await.unwrap();
        assert_eq!(ask(&approvals, "alice", &id, key(1)).await, None);
        fixture.drain();
        approvals.remove("alice", &approval).await.unwrap();
        // The connection the approval allowed ends with it.
        assert_eq!(fixture.drain().1.len(), 1);
        assert_eq!(
            ask(&approvals, "alice", &id, key(1)).await,
            Some(RejectReason::PendingApproval)
        );
        assert!(approvals.list("alice").await.unwrap().decisions.is_empty());
    }

    /// A flood of strangers cannot push out an agent that waits already, and agents that stop
    /// asking disappear with an event.
    #[tokio::test(start_paused = true)]
    async fn waiting_list_is_bounded_and_expires() {
        let mut fixture = Fixture::new();
        let approvals = fixture.approvals.clone();
        let first = AgentId::generate();
        ask(&approvals, "alice", &first, key(1)).await;
        for number in 0..=MAX_PENDING {
            ask(&approvals, "alice", &AgentId::generate(), key(number as u8)).await;
        }
        let pending = approvals.list("alice").await.unwrap().pending;
        assert_eq!(pending.len(), MAX_PENDING);
        // The oldest agent is still there and first.
        assert_eq!(pending[0].agent_id, first);
        // One user's flood does not use up another user's list.
        ask(&approvals, "bob", &first, key(1)).await;
        assert_eq!(approvals.list("bob").await.unwrap().pending.len(), 1);

        tokio::time::advance(PENDING_LIFETIME / 2).await;
        ask(&approvals, "alice", &first, key(1)).await;
        tokio::time::advance(PENDING_LIFETIME / 2).await;
        fixture.drain();
        // Reading the list first must not drop them silently, or no browser would hear of it.
        approvals.list("alice").await.unwrap();
        approvals.expire().await;
        // Both users' lists changed.
        assert_eq!(fixture.drain().0, 2);
        let pending = approvals.list("alice").await.unwrap().pending;
        // Only the agent that kept asking stays.
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].agent_id, first);
    }

    /// Removing an approval waits for a registration that already passed the check, so the
    /// removal always finds the connection it has to end.
    #[tokio::test]
    async fn removal_waits_for_a_registration_in_progress() {
        let mut fixture = Fixture::new();
        let approvals = fixture.approvals.clone();
        let agent = AgentKey::new("alice", AgentId::generate());
        let id = approval_id(&agent.id, &key(1));
        ask(&approvals, "alice", &agent.id, key(1)).await;
        approvals.approve("alice", &id).await.unwrap();
        fixture.drain();
        let guard = approvals.lock("alice").await.unwrap();
        let removal = approvals.remove("alice", &id);
        tokio::pin!(removal);
        // The agent is between the check and its registration.
        assert!(futures_util::poll!(&mut removal).is_pending());
        assert!(fixture.drain().1.is_empty());
        drop(guard);
        removal.await.unwrap();
        // The router hears of the removal only after the registration.
        assert_eq!(fixture.drain().1.len(), 1);
    }

    /// A damaged file refuses agents instead of forgetting every decision.
    #[tokio::test]
    async fn damaged_file_is_an_error_and_stays() {
        let fixture = Fixture::new();
        let paths = AppPaths::for_home("redoor-test", fixture.directory.path());
        let directory = prepare_user_directory(&paths, "alice").await.unwrap();
        let path = directory.join(APPROVALS_FILE);
        tokio::fs::write(&path, "{").await.unwrap();
        assert!(fixture.approvals.list("alice").await.is_err());
        // A later attempt must not take the damaged file for an empty one either.
        assert!(fixture.approvals.list("alice").await.is_err());
        assert_eq!(tokio::fs::read_to_string(&path).await.unwrap(), "{");
    }
}
