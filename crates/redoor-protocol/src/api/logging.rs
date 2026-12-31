//! Runtime logging-threshold REST bodies.

use crate::wire::log::Level;
use serde::{Deserialize, Serialize};
use specta::Type;

/// Carries a requested runtime threshold without overloading stream protocol data.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Type)]
pub struct LoggingLevelRequest {
    pub level: Level,
}

/// Returns the authoritative threshold after a read or successful update.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Type)]
pub struct LoggingLevelResponse {
    pub level: Level,
}
