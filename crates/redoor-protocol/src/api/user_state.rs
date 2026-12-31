//! Per-account UI state persisted by the server.

use serde::{Deserialize, Serialize};
use specta::Type;

/// Replacement JSON document written through to the login account's state file.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct UpdateUserStateRequest {
    /// Uninterpreted JSON that replaces the previous document.
    #[specta(type = specta_typescript::Unknown)]
    pub state: serde_json::Value,
    /// Revision of the document `state` was made from. The write is refused when another one
    /// is stored meanwhile, because replacing it would undo what another window saved.
    /// Without it the document is replaced whatever it is.
    #[serde(default)]
    #[specta(optional)]
    pub revision: Option<String>,
}

/// JSON document restored from the login account's state file so the UI can hydrate preferences.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct UserStateResponse {
    /// Uninterpreted JSON previously persisted for this account.
    #[specta(type = specta_typescript::Unknown)]
    pub state: serde_json::Value,
    /// Identifies this content, to send along with the next update.
    pub revision: String,
}
