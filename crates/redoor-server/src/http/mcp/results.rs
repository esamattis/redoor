//! Typed results of the simple MCP tools. One struct both builds `structuredContent` and
//! generates the published output schema, so a changed field cannot leave its schema behind.
//!
//! Command output and operation state are described by hand in `output_schema`, because their
//! fields depend on the mode, the requested pipes and the kind of operation.
//!
//! As in `args`, field comments are published and struct comments are not. Clients cache
//! schemas, so fields may be added but not removed or made nullable.

use redoor_protocol::{
    api::{
        agents::{AgentConnectionStatus, AgentInfoResponse},
        files::LsEntry,
        search::FileSearchEntry,
    },
    ids::AgentId,
};
use schemars::JsonSchema;
use serde::Serialize;
use uuid::Uuid;

use super::args::ContentEncoding;

/// Result of `hello`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct HelloResult {
    pub(super) greeting: String,
}

/// Result of `list_devices`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct ListDevicesResult {
    pub(super) devices: Vec<Device>,
}

/// Result of `get_device`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct GetDeviceResult {
    pub(super) device: Device,
}

/// The part of the REST inventory that is safe to show a token: no connection configuration.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct Device {
    #[schemars(with = "String")]
    device_id: AgentId,
    display_name: String,
    /// Tools work only on connected devices
    status: AgentConnectionStatus,
    managed: bool,
    default_working_directory: Option<String>,
    supported_features: DeviceFeatures,
}

/// Optional abilities a caller has to know before choosing arguments.
#[derive(Debug, Serialize, JsonSchema)]
struct DeviceFeatures {
    trash: bool,
    trash_restore: bool,
}

impl From<AgentInfoResponse> for Device {
    /// Reduces the REST inventory model to the MCP device contract.
    fn from(agent: AgentInfoResponse) -> Self {
        Self {
            device_id: agent.id,
            display_name: agent.name,
            status: agent.status,
            managed: agent.managed,
            default_working_directory: agent.cwd,
            supported_features: DeviceFeatures {
                trash: agent.supports_move_to_trash,
                trash_restore: agent.supports_trash,
            },
        }
    }
}

/// Result of `cancel_operation`; accepting a cancellation does not prove the work ended.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct CancelOperationResult {
    #[schemars(with = "String")]
    pub(super) operation_id: Uuid,
    pub(super) cancellation_accepted: bool,
    pub(super) termination_acknowledged: bool,
}

/// Result of `list_directory`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct ListDirectoryResult {
    pub(super) path: String,
    pub(super) entries: Vec<LsEntry>,
    pub(super) truncated: bool,
}

/// Result of `stat_path`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct StatPathResult {
    pub(super) path: String,
    pub(super) size: u64,
    pub(super) is_file: bool,
    pub(super) is_directory: bool,
    pub(super) mime_type: String,
}

/// Result of `read_file`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct ReadFileResult {
    pub(super) path: String,
    pub(super) offset: u64,
    pub(super) next_offset: u64,
    pub(super) more: bool,
    /// Encoding of content
    pub(super) encoding: ContentEncoding,
    pub(super) content: String,
}

/// Result of `write_file`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct WriteFileResult {
    pub(super) path: String,
    pub(super) bytes_written: u64,
}

/// Result of `copy_path` and `move_path`, which only admit the work.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct TransferResult {
    #[schemars(with = "String")]
    pub(super) operation_id: Uuid,
    /// Poll get_operation for the outcome
    pub(super) state: AdmittedState,
}

/// The only state an admission reports; `get_operation` tells how the work went.
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum AdmittedState {
    Running,
}

/// Result of `delete_path`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct DeletePathResult {
    pub(super) path: String,
    pub(super) deleted: bool,
}

/// Result of `create_directory`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct CreateDirectoryResult {
    pub(super) path: String,
    pub(super) created: bool,
}

/// Result of `search_paths`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct SearchPathsResult {
    pub(super) matches: Vec<FileSearchEntry>,
    pub(super) timed_out: bool,
    pub(super) truncated: bool,
    pub(super) omitted: u64,
    pub(super) matching: &'static str,
}

/// Result of `start_managed_agent`; the device connects later.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct StartManagedAgentResult {
    #[schemars(with = "String")]
    pub(super) device_id: AgentId,
    pub(super) accepted: bool,
    pub(super) poll_device: bool,
}

/// Result of `stop_managed_agent`.
#[derive(Debug, Serialize, JsonSchema)]
pub(super) struct StopManagedAgentResult {
    #[schemars(with = "String")]
    pub(super) device_id: AgentId,
    pub(super) cleanup_complete: bool,
}
