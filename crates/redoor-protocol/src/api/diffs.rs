//! Server-generated diffs between two agent files.

use crate::ids::AgentId;
use serde::{Deserialize, Serialize};
use specta::Type;

/// Identifies one agent-side file participating in a server-generated diff.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DiffEndpoint {
    pub agent: AgentId,
    pub path: String,
}

/// Selects two ordered files without requiring them to share an agent or path.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DiffFilesRequest {
    pub left: DiffEndpoint,
    pub right: DiffEndpoint,
}

/// Returns text in the conventional unified diff representation used by patch tools.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DiffFilesResponse {
    pub unified_diff: String,
    /// True when the patch holds every unchanged line of the files, so the UI can fold and
    /// expand context without diffing again.
    pub full_context: bool,
}
