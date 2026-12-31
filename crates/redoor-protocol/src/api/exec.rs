//! Streaming process execution REST bodies.

use crate::ids::RequestId;
use serde::{Deserialize, Serialize};
use specta::Type;

/// HTTP 202 accepts retained cancellation delivery; only an agent terminal event acknowledges termination.
#[derive(Debug, Serialize, Deserialize, Type)]
pub struct CancelExecutionResponse {
    pub execution_id: RequestId,
}
