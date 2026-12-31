//! Approval of agents the server did not start itself.
//!
//! The agent token alone must not be enough to add a device, because a leaked token could
//! then be misused at once. A signed-in user decides about each new agent key instead.

use crate::ids::{AgentId, UnixTimestampMillis};
use serde::{Deserialize, Serialize};
use specta::Type;

/// Everything the Devices page and the approval notification show about agent keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AgentApprovalsResponse {
    /// Agents trying to connect right now that nobody decided about, oldest first.
    pub pending: Vec<PendingAgent>,
    /// Stored decisions, including those of devices that are offline.
    pub decisions: Vec<AgentKeyDecision>,
}

/// An agent that proved the agent token and its own key but is not approved.
///
/// Names and addresses are the agent's own claims, so a user compares `fingerprint` with the
/// one the agent logs to be sure which machine is asking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct PendingAgent {
    /// Opaque id of this device id and key pair. Decisions name it, so approving can never
    /// apply to another key that started asking after the page was drawn.
    pub id: String,
    pub agent_id: AgentId,
    pub agent_name: String,
    pub hostname: String,
    pub username: String,
    pub os: String,
    pub arch: String,
    pub version: String,
    /// `SHA256:…` fingerprint of the agent's public key, in the form ssh shows.
    pub fingerprint: String,
    /// Peer address of the connection; the proxy's address behind a reverse proxy.
    pub remote_address: String,
    /// Client address a reverse proxy claims; unverified.
    pub forwarded_for: Option<String>,
    pub first_seen: UnixTimestampMillis,
    pub last_seen: UnixTimestampMillis,
    /// Set when the device is already approved with another key. That is either a
    /// reinstalled agent or someone posing as the device, so the UI warns about it.
    pub approved_fingerprint: Option<String>,
}

/// What a user decided about one agent key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AgentDecision {
    Approved,
    /// Remembered so a denied agent, which keeps retrying, does not ask again.
    Denied,
}

/// One stored decision. Removing it makes the agent ask again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AgentKeyDecision {
    /// Same id the agent had while it was pending.
    pub id: String,
    pub agent_id: AgentId,
    /// Name the agent last connected or asked with, because an offline device is not in the
    /// device list.
    pub agent_name: String,
    pub hostname: String,
    pub fingerprint: String,
    pub decision: AgentDecision,
    pub decided_at: UnixTimestampMillis,
}
