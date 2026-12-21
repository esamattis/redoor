//! Schema-driven MCP device tool catalog and authorized dispatch.

use crate::actors::router::{CopyOperation, OutputStreamTracking, RouterMsg};
use crate::watchdog::WatchdogHandle;
use crate::workspaces::AgentKey;
use base64::{Engine, engine::general_purpose::STANDARD};
use redoor_protocol::wire::request::{self, LsResponse};
use redoor_protocol::{
    api::{
        files::CreationOwnershipOptions,
        search::{ContentGrepResponse, FindRequest, GrepRequest, MAX_GREP_CONTEXT_LINES},
        tokens::Permission::{
            self, AgentsManage, CommandsExecute, FilesDelete, FilesRead, FilesWrite,
        },
        transfers::CopyEndpoint,
    },
    ids::{AgentId, RequestId, TransferId},
    wire::{
        command::Command,
        exec::{ExecEvent, ExecRequest},
    },
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::{
    args::{
        ContentEncoding, DeleteMode, DeletePathArgs, DeviceArgs, HelloArgs, INLINE_FILE_LIMIT,
        INLINE_OUTPUT_LIMIT, MAX_NAME_LENGTH, MIN_PAGE_LIMIT, NoArgs, NonemptyString,
        OperationArgs, OutputSelection, PathArgs, ReadCommandOutputArgs, ReadFileArgs,
        RunCommandArgs, RunMode, SearchContentsArgs, SearchPathsArgs, TransferArgs, WriteFileArgs,
        parse, search_seconds,
    },
    command_output::{self, LineAssembler},
    error::McpError,
    generated_schema,
    operations::{OperationRecord, OperationRegistry, Pipe, SpoolState},
    output_schema,
    results::{
        AdmittedState, CancelOperationResult, CreateDirectoryResult, DeletePathResult, Device,
        GetDeviceResult, HelloResult, ListDevicesResult, ListDirectoryResult, ReadFileResult,
        SearchPathsResult, StartManagedAgentResult, StatPathResult, StopManagedAgentResult,
        TransferResult, WriteFileResult,
    },
    schema::{WireProtocol, server_metadata},
};
use crate::http::{
    access::Principal,
    agent_client::{CreateDirectory, Ls, Metadata, RawDelete, Trash},
    error::ApiError,
    services::{
        output::OutputStream,
        search::AgentSearch,
        transfer::{CopySpec, StartedCopy},
        upload::{AgentUpload, UploadStart},
    },
    state::ServerState,
};

/// Truncates directory listings so one large directory cannot blow up an MCP response.
const MAX_DIRECTORY_ENTRIES: usize = 2_000;

/// A compact definition keeps annotations, schemas and permissions consistent with dispatch.
struct ToolDefinition {
    name: &'static str,
    description: &'static str,
    read_only: bool,
    destructive: bool,
    /// What a token must hold (on some device) to use the tool at all; `tools/list` hides the
    /// rest. Each call still checks the permissions on the devices it actually touches.
    permissions: &'static [Permission],
    /// Schema of the arguments, generated from the struct that `call_result` parses them into.
    input: fn() -> Value,
    /// Schema of the tool's `structuredContent`; mandatory, so no tool ships without one.
    output: fn() -> Value,
}

/// Single source for the advertised tool catalog and the names accepted by dispatch.
const TOOLS: &[ToolDefinition] = &[
    ToolDefinition {
        name: "hello",
        description: "Return a bounded greeting without accessing devices.",
        read_only: true,
        destructive: false,
        permissions: &[],
        input: generated_schema::input::<HelloArgs>,
        output: generated_schema::output::<HelloResult>,
    },
    ToolDefinition {
        name: "list_devices",
        description: "List devices visible to this token.",
        read_only: true,
        destructive: false,
        permissions: &[],
        input: generated_schema::input::<NoArgs>,
        output: generated_schema::output::<ListDevicesResult>,
    },
    ToolDefinition {
        name: "get_device",
        description: "Get one visible device.",
        read_only: true,
        destructive: false,
        permissions: &[],
        input: generated_schema::input::<DeviceArgs>,
        output: generated_schema::output::<GetDeviceResult>,
    },
    ToolDefinition {
        name: "run_command",
        description: "Run an argv-based non-PTY command. In the default foreground mode the result carries the exit status and the output as text (`stdout`, `stderr`); long output keeps its head and tail with an omitted-bytes marker between them. With `mode: \"background\"` it returns an operation id to poll with get_operation and page with read_command_output.",
        read_only: false,
        destructive: true,
        permissions: &[CommandsExecute],
        input: generated_schema::input::<RunCommandArgs>,
        output: output_schema::run_command,
    },
    ToolDefinition {
        name: "get_operation",
        description: "Read the state of an operation this token started.",
        read_only: true,
        destructive: false,
        permissions: &[],
        input: generated_schema::input::<OperationArgs>,
        output: output_schema::get_operation,
    },
    ToolDefinition {
        name: "read_command_output",
        description: "Page a command's retained output as text. Each pipe pages separately: pass `stdout_offset`/`stderr_offset` from the previous result's `next_offsets`, and `stream` to read only `stdout` or `stderr`. Pages never split a UTF-8 character; `binary` is true when invalid UTF-8 was replaced.",
        read_only: true,
        destructive: false,
        permissions: &[CommandsExecute],
        input: generated_schema::input::<ReadCommandOutputArgs>,
        output: output_schema::read_command_output,
    },
    ToolDefinition {
        name: "cancel_operation",
        description: "Request cancellation of owned work.",
        read_only: false,
        destructive: true,
        permissions: &[],
        input: generated_schema::input::<OperationArgs>,
        output: generated_schema::output::<CancelOperationResult>,
    },
    ToolDefinition {
        name: "list_directory",
        description: "List a bounded remote directory.",
        read_only: true,
        destructive: false,
        permissions: &[FilesRead],
        input: generated_schema::input::<PathArgs>,
        output: generated_schema::output::<ListDirectoryResult>,
    },
    ToolDefinition {
        name: "stat_path",
        description: "Read remote path metadata.",
        read_only: true,
        destructive: false,
        permissions: &[FilesRead],
        input: generated_schema::input::<PathArgs>,
        output: generated_schema::output::<StatPathResult>,
    },
    ToolDefinition {
        name: "read_file",
        description: "Read a bounded remote file range.",
        read_only: true,
        destructive: false,
        permissions: &[FilesRead],
        input: generated_schema::input::<ReadFileArgs>,
        output: generated_schema::output::<ReadFileResult>,
    },
    ToolDefinition {
        name: "write_file",
        description: "Write bounded content using explicit conflict policy.",
        read_only: false,
        destructive: true,
        permissions: &[FilesWrite],
        input: generated_schema::input::<WriteFileArgs>,
        output: generated_schema::output::<WriteFileResult>,
    },
    ToolDefinition {
        name: "copy_path",
        description: "Copy a file or directory through the streaming pipeline.",
        read_only: false,
        destructive: false,
        permissions: &[FilesRead, FilesWrite],
        input: generated_schema::input::<TransferArgs>,
        output: generated_schema::output::<TransferResult>,
    },
    ToolDefinition {
        name: "move_path",
        description: "Atomically rename or copy then delete a path.",
        read_only: false,
        destructive: true,
        permissions: &[FilesRead, FilesWrite, FilesDelete],
        input: generated_schema::input::<TransferArgs>,
        output: generated_schema::output::<TransferResult>,
    },
    ToolDefinition {
        name: "delete_path",
        description: "Trash or permanently delete an explicit path.",
        read_only: false,
        destructive: true,
        permissions: &[FilesDelete],
        input: generated_schema::input::<DeletePathArgs>,
        output: generated_schema::output::<DeletePathResult>,
    },
    ToolDefinition {
        name: "create_directory",
        description: "Create a remote directory.",
        read_only: false,
        destructive: false,
        permissions: &[FilesWrite],
        input: generated_schema::input::<PathArgs>,
        output: generated_schema::output::<CreateDirectoryResult>,
    },
    ToolDefinition {
        name: "search_paths",
        description: "Search names below one absolute root.",
        read_only: true,
        destructive: false,
        permissions: &[FilesRead],
        input: generated_schema::input::<SearchPathsArgs>,
        output: generated_schema::output::<SearchPathsResult>,
    },
    ToolDefinition {
        name: "search_contents",
        description: "Search bounded text matches below one root.",
        read_only: true,
        destructive: false,
        permissions: &[FilesRead],
        input: generated_schema::input::<SearchContentsArgs>,
        output: generated_schema::output::<ContentGrepResponse>,
    },
    ToolDefinition {
        name: "start_managed_agent",
        description: "Set a managed device's desired state to running.",
        read_only: false,
        destructive: false,
        permissions: &[AgentsManage],
        input: generated_schema::input::<DeviceArgs>,
        output: generated_schema::output::<StartManagedAgentResult>,
    },
    ToolDefinition {
        name: "stop_managed_agent",
        description: "Stop a managed device and wait for cleanup.",
        read_only: false,
        destructive: true,
        permissions: &[AgentsManage],
        input: generated_schema::input::<DeviceArgs>,
        output: generated_schema::output::<StopManagedAgentResult>,
    },
];

/// Returns deterministic schemas for the tools this token's permissions allow, so the model
/// only sees what it can actually do.
pub(super) fn list_result(
    principal: &Principal,
    params: &Value,
    id: &Value,
    protocol: WireProtocol,
) -> Result<Value, McpError> {
    let object = object(params, "params", id)?;
    if object.get("cursor").is_some_and(|cursor| !cursor.is_null()) {
        return Err(invalid("The tool catalog has one page", id));
    }
    let with_dialect = |mut schema: Value| {
        merge(
            &mut schema,
            json!({"$schema":"https://json-schema.org/draft/2020-12/schema"}),
        );
        schema
    };
    let tools = TOOLS.iter().filter(|tool| tool.permissions.iter().all(|permission| principal.holds(*permission))).map(|tool| json!({
        "name": tool.name, "description": tool.description,
        "inputSchema": (tool.input)(),
        "outputSchema": with_dialect((tool.output)()),
        "annotations": {"readOnlyHint":tool.read_only,"destructiveHint":tool.destructive,"idempotentHint":tool.read_only,"openWorldHint":tool.name == "run_command"}
    })).collect::<Vec<_>>();
    Ok(match protocol {
        WireProtocol::Stateless2026 => json!({
            "resultType": "complete",
            "tools": tools,
            "ttlMs": 300000,
            "cacheScope": "private",
            "_meta": server_metadata()
        }),
        WireProtocol::Streamable2025 => json!({ "tools": tools }),
    })
}

/// Dispatches one authorized tool without loopback HTTP or retained client session state.
pub(super) async fn call_result(
    state: &ServerState,
    principal: &Principal,
    params: &Value,
    id: &Value,
    protocol: WireProtocol,
) -> Result<Value, McpError> {
    let request = object(params, "params", id)?;
    let name = string(request, "name", id)?;
    if !TOOLS.iter().any(|tool| tool.name == name) {
        return Err(invalid(format!("Unknown tool: {name}"), id));
    }
    let empty = Value::Object(Map::new());
    let args = object(
        request.get("arguments").unwrap_or(&empty),
        "tool arguments",
        id,
    )?;
    let result = match name {
        "hello" => json_result(hello(parse(args, id)?, id)?, id)?,
        "list_devices" => {
            let NoArgs {} = parse(args, id)?;
            json_result(list_devices(state, principal, id).await?, id)?
        }
        "get_device" => json_result(
            get_device(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "run_command" => run_command(state, principal, parse(args, id)?, id).await?,
        "get_operation" => get_operation(state, principal, parse(args, id)?, id).await?,
        "read_command_output" => {
            read_command_output(state, principal, parse(args, id)?, id).await?
        }
        "cancel_operation" => json_result(
            cancel_operation(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "list_directory" => json_result(
            list_directory(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "stat_path" => json_result(stat_path(state, principal, parse(args, id)?, id).await?, id)?,
        "read_file" => json_result(read_file(state, principal, parse(args, id)?, id).await?, id)?,
        "write_file" => json_result(
            write_file(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "copy_path" => transfer(state, principal, args, id, false).await?,
        "move_path" => transfer(state, principal, args, id, true).await?,
        "delete_path" => json_result(
            delete_path(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "create_directory" => json_result(
            create_directory(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "search_paths" => json_result(
            search_paths(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "search_contents" => json_result(
            search_contents(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "start_managed_agent" => json_result(
            start_managed_agent(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        "stop_managed_agent" => json_result(
            stop_managed_agent(state, principal, parse(args, id)?, id).await?,
            id,
        )?,
        _ => unreachable!(),
    };
    Ok(complete(name, result, protocol))
}

/// Serializes a typed tool result into `structuredContent`.
fn json_result(result: impl Serialize, id: &Value) -> Result<Value, McpError> {
    serde_json::to_value(result).map_err(|error| op(error.to_string(), id))
}

/// Wraps structured tool output with a text block carrying the same result.
///
/// Many MCP clients show the model only the text block, so it must hold the real result: the
/// serialized structured content, or for command output a plain-text rendering the model can
/// read without unescaping.
fn complete(name: &str, value: Value, protocol: WireProtocol) -> Value {
    let text = match name {
        "hello" => value
            .get("greeting")
            .and_then(Value::as_str)
            .unwrap_or("Hello from Redoor!")
            .to_string(),
        // Background admissions carry no output, so their JSON is the clearer result.
        "run_command" | "read_command_output" if value.get("next_offsets").is_some() => {
            command_output::render_text(&value)
        }
        _ => value.to_string(),
    };
    match protocol {
        WireProtocol::Stateless2026 => json!({
            "resultType": "complete",
            "content": [{"type": "text", "text": text}],
            "structuredContent": value,
            "isError": false,
            "_meta": server_metadata()
        }),
        WireProtocol::Streamable2025 => json!({
            "content": [{"type": "text", "text": text}],
            "structuredContent": value,
            "isError": false
        }),
    }
}
/// Keeps the protocol smoke test harmless and independently bounded.
fn hello(args: HelloArgs, id: &Value) -> Result<HelloResult, McpError> {
    let greeting = match args.name {
        None => "Hello from Redoor!".to_string(),
        Some(name) if !name.is_empty() && name.chars().count() <= MAX_NAME_LENGTH => {
            format!("Hello, {name}, from Redoor!")
        }
        Some(_) => return Err(invalid("hello name must contain 1 to 64 characters", id)),
    };
    Ok(HelloResult { greeting })
}

/// Filters retained inventory before serialization so disallowed IDs are never disclosed.
async fn list_devices(
    state: &ServerState,
    principal: &Principal,
    id: &Value,
) -> Result<ListDevicesResult, McpError> {
    let devices = crate::http::agents::list_agent_snapshots(state, principal.owner())
        .await
        .map_err(|error| op(error.to_string(), id))?
        .into_iter()
        .filter(|agent| principal.can_see(&agent.id))
        .map(Device::from)
        .collect();
    Ok(ListDevicesResult { devices })
}
/// Returns one in-scope device without exposing connection configuration.
async fn get_device(
    state: &ServerState,
    principal: &Principal,
    args: DeviceArgs,
    id: &Value,
) -> Result<GetDeviceResult, McpError> {
    let agent_id = authorize_device(state, principal, &[], &args.device_id, id).await?;
    let agent = crate::http::agents::list_agent_snapshots(state, principal.owner())
        .await
        .map_err(|error| op(error.to_string(), id))?
        .into_iter()
        .find(|agent| agent.id == agent_id.id)
        .ok_or_else(|| op("Device not found", id))?;
    Ok(GetDeviceResult {
        device: agent.into(),
    })
}
/// Admits foreground or independently owned background non-PTY execution.
async fn run_command(
    state: &ServerState,
    principal: &Principal,
    args: RunCommandArgs,
    id: &Value,
) -> Result<Value, McpError> {
    let agent_id =
        authorize_device(state, principal, &[CommandsExecute], &args.device_id, id).await?;
    let output_limit = args
        .output_limit
        .min(state.mcp.operations.per_job_quota() as u64) as usize;
    let request = ExecRequest {
        argv: args.argv,
        cwd: Some(args.cwd.0),
        env: args.environment,
        timeout_ms: Some(args.deadline_ms),
    };
    request.validate().map_err(|error| invalid(error, id))?;
    let record = state
        .mcp
        .operations
        .create(
            owner(principal, id)?,
            vec![agent_id.id.to_string()],
            "command",
        )
        .await
        .map_err(|error| {
            op(
                format!("Failed recording operation admission: {error:#}"),
                id,
            )
        })?;
    let (output, terminal) =
        match OutputStream::open_execution(&state.router_ref, agent_id, request).await {
            Ok(value) => value,
            Err(error) => {
                let mut current = record.lock().await;
                current.state = "failed".to_string();
                current.terminal =
                    Some(json!({"reason":"admission_failed","error":error.to_string()}));
                drop(current);
                let _ = state.mcp.operations.update(&record).await;
                return Err(op("Execution admission failed", id));
            }
        };
    let remote_id = output.request_id();
    {
        let mut record = record.lock().await;
        record.remote_id = Some(remote_id.0);
        record.state = "running".to_string();
    }
    state
        .mcp
        .operations
        .update(&record)
        .await
        .map_err(|error| op(format!("Failed persisting execution: {error:#}"), id))?;
    let operation_id = record.lock().await.id;
    let task = drain_execution(
        state.mcp.operations.clone(),
        record.clone(),
        output,
        terminal,
        output_limit,
    );
    if args.mode == RunMode::Background {
        redoor_core::logging::spawn_in_user_scope(task);
        Ok(json!({"operation_id":operation_id,"state":"running"}))
    } else {
        task.await;
        let mut result = operation_json(&*record.lock().await);
        let output = output_fields(
            &state.mcp.operations,
            &record,
            &[(Pipe::Stdout, 0), (Pipe::Stderr, 0)],
            INLINE_OUTPUT_LIMIT,
            true,
        )
        .await
        .map_err(|error| op(format!("Failed reading retained output: {error:#}"), id))?;
        merge(&mut result, output);
        Ok(result)
    }
}

/// Drains output under backpressure even after the retention quota is exhausted.
///
/// The agent's NDJSON lines are decoded here, so the spools hold each pipe's raw bytes and
/// readers never parse or base64-decode. The agent sends the exit status as its result after
/// the output, so the output is read to its end first and the status is then taken from the
/// terminal lane.
async fn drain_execution(
    operations: OperationRegistry,
    record: Arc<Mutex<OperationRecord>>,
    mut output: OutputStream,
    mut terminal: tokio::sync::watch::Receiver<Option<ExecEvent>>,
    limit: usize,
) {
    let mut lines = LineAssembler::default();
    let mut ended = false;
    // Once the operation is failed its spools are final: startup only distrusts the rings of
    // active work, so a failed record must never see another in-place ring write. Output is
    // still drained afterwards, only no longer retained.
    let mut retaining = true;
    while let Some(item) = output.recv().await {
        let chunk = match item {
            Ok(chunk) => chunk,
            Err(_) => {
                retaining = false;
                record.lock().await.state = "failed".to_string();
                continue;
            }
        };
        if !retaining {
            continue;
        }
        ended |= chunk.is_last;
        let decoded = match lines.push(&chunk.data) {
            Ok(decoded) => decoded,
            Err(error) => return fail_output(&operations, &record, output, error).await,
        };
        if operations
            .append_output(&record, decoded.stdout, decoded.stderr, limit)
            .await
            .is_err()
        {
            retaining = false;
            record.lock().await.state = "failed".to_string();
        }
    }
    if ended && let Err(error) = lines.finish() {
        return fail_output(&operations, &record, output, error).await;
    }
    let event = loop {
        let current = terminal.borrow_and_update().clone();
        if current.is_some() {
            break current;
        }
        // A closed lane means the router dropped the execution without a result.
        if terminal.changed().await.is_err() {
            break None;
        }
    };
    if let Some(event) = event {
        finish_execution(&operations, &record, event).await;
        output.disarm();
        return;
    }
    let mut current = record.lock().await;
    if current.terminal.is_none() {
        current.state = "unknown".to_string();
    }
    drop(current);
    let _ = operations.update(&record).await;
}

/// Ends an execution whose output stream broke the line protocol.
///
/// Dropping the still armed stream cancels the agent's process, since output that can no
/// longer be decoded must not keep running unobserved.
async fn fail_output(
    operations: &OperationRegistry,
    record: &Arc<Mutex<OperationRecord>>,
    output: OutputStream,
    error: String,
) {
    drop(output);
    redoor_core::log!(
        redoor_protocol::wire::log::Level::Error,
        "Failing MCP command with invalid output: {error}"
    );
    let mut current = record.lock().await;
    current.state = "failed".to_string();
    current.remote_id = None;
    current.terminal = Some(json!({"reason":"invalid_output","error":error}));
    drop(current);
    let _ = operations.update(record).await;
}

/// Records only an agent terminal acknowledgement as proof of process termination.
async fn finish_execution(
    operations: &OperationRegistry,
    record: &Arc<Mutex<OperationRecord>>,
    event: ExecEvent,
) {
    let mut current = record.lock().await;
    current.state = match event {
        ExecEvent::Exit { .. } => "completed",
        ExecEvent::Canceled => "canceled",
        ExecEvent::TimedOut => "timed_out",
        _ => "failed",
    }
    .to_string();
    current.remote_id = None;
    current.terminal = serde_json::to_value(event).ok();
    drop(current);
    let _ = operations.update(record).await;
}
/// Resolves an operation only for the token that started it; rotation keeps the token id.
async fn owned_operation(
    state: &ServerState,
    principal: &Principal,
    operation_id: Uuid,
    id: &Value,
) -> Result<Arc<Mutex<OperationRecord>>, McpError> {
    let record = state
        .mcp
        .operations
        .get(operation_id)
        .await
        .map_err(|error| op(format!("Failed reading operation registry: {error:#}"), id))?
        .ok_or_else(|| McpError::operation_not_found("Operation not found", Some(id.clone())))?;
    if principal.token_id() != Some(record.lock().await.owner_token) {
        return Err(McpError::forbidden(
            "Operation belongs to another token",
            Some(id.clone()),
        ));
    }
    Ok(record)
}
/// Returns durable state without depending on the router's prunable transfer history.
async fn get_operation(
    state: &ServerState,
    principal: &Principal,
    args: OperationArgs,
    id: &Value,
) -> Result<Value, McpError> {
    let record = owned_operation(state, principal, args.operation_id, id).await?;
    {
        let current = record.lock().await;
        recheck_operation_access(principal, &current, id)?;
    }
    let record = record.lock().await;
    Ok(operation_json(&record))
}

/// Drains a retained terminal notification independently of client polling and router history.
async fn collect_transfer(
    operations: OperationRegistry,
    record: Arc<Mutex<OperationRecord>>,
    mut terminal: tokio::sync::watch::Receiver<
        Option<redoor_protocol::api::transfers::TransferProgressEntry>,
    >,
) {
    loop {
        let transfer = terminal.borrow_and_update().clone();
        if let Some(transfer) = transfer {
            let mut current = record.lock().await;
            current.state = match transfer.state {
                redoor_protocol::api::transfers::TransferProgressState::Canceled => "canceled",
                redoor_protocol::api::transfers::TransferProgressState::Errored => "failed",
                redoor_protocol::api::transfers::TransferProgressState::Completed => "completed",
                _ => "unknown",
            }
            .to_string();
            current.remote_id = None;
            current.terminal = Some(json!({
                "transferred_bytes": transfer.transferred_bytes,
                "total_bytes": transfer.total_bytes,
                "error": transfer.error,
                "atomic": transfer.atomic
            }));
            drop(current);
            if let Err(error) = operations.update(&record).await {
                redoor_core::log!(
                    redoor_protocol::wire::log::Level::Error,
                    "Failed persisting MCP transfer completion: {error:#}"
                );
            }
            return;
        }
        if terminal.changed().await.is_err() {
            let mut current = record.lock().await;
            current.state = "unknown".to_string();
            current.remote_id = None;
            drop(current);
            let _ = operations.update(&record).await;
            return;
        }
    }
}
/// Serializes lifecycle metadata, plus for commands how much output is retained, without
/// embedding the output itself.
fn operation_json(record: &OperationRecord) -> Value {
    let mut result = json!({"operation_id":record.id,"kind":record.kind,"state":record.state,"termination":record.terminal,"cancel_requested":record.cancel_requested});
    if record.kind == "command" {
        let per_pipe = |measure: fn(&SpoolState) -> u64| {
            Value::Object(
                Pipe::ALL
                    .iter()
                    .map(|pipe| (pipe.name().to_string(), json!(measure(record.spool(*pipe)))))
                    .collect(),
            )
        };
        merge(
            &mut result,
            json!({
                "retained_bytes": per_pipe(SpoolState::retained),
                "omitted_bytes": per_pipe(SpoolState::omitted),
                "truncated": Pipe::ALL.iter().any(|pipe| record.spool(*pipe).omitted() > 0),
            }),
        );
    }
    result
}

/// Copies the fields of `extra` into the object `target`, replacing equally named ones.
fn merge(target: &mut Value, extra: Value) {
    if let (Value::Object(target), Value::Object(extra)) = (target, extra) {
        target.extend(extra);
    }
}

/// Reads pages of the requested pipes as text and returns the shared output fields:
/// `stdout`/`stderr`, `binary`, `next_offsets`, `retained_bytes`, `omitted_bytes`,
/// `truncated` and `more`.
///
/// `budget` bounds the bytes of all pages together and is shared between the pipes by
/// need. With `elide`, a pipe whose retained output exceeds its share shows its first and
/// last parts with a marker between them instead of only its start, because a command's
/// errors are usually at its end; the skipped middle stays available from `next_offsets`.
async fn output_fields(
    operations: &OperationRegistry,
    record: &Arc<Mutex<OperationRecord>>,
    pipes: &[(Pipe, u64)],
    budget: u64,
    elide: bool,
) -> anyhow::Result<Value> {
    let (settled, remaining) = {
        let current = record.lock().await;
        let remaining = pipes
            .iter()
            .map(|(pipe, offset)| current.spool(*pipe).retained().saturating_sub(*offset))
            .collect::<Vec<_>>();
        (!current.is_active(), remaining)
    };
    let shares = match remaining.as_slice() {
        [first, second] => {
            let (first, second) = command_output::split_budget(budget, *first, *second);
            vec![first, second]
        }
        _ => vec![budget],
    };
    let mut result = Map::new();
    let (mut next_offsets, mut retained, mut omitted) = (Map::new(), Map::new(), Map::new());
    let (mut binary, mut more) = (false, false);
    for (((pipe, offset), share), remaining) in pipes.iter().zip(shares).zip(remaining) {
        // At least one whole UTF-8 character per pipe, so a page never has to split one.
        let share = share.max(remaining.min(MIN_PAGE_LIMIT));
        let elided = elide && remaining > share;
        let first_len = if elided { share / 2 } else { share };
        let (state, bytes) = operations
            .read_output(record, *pipe, *offset, first_len)
            .await?;
        let page = if elided {
            let first = command_output::render_page(&state, *offset, &bytes, settled, false);
            let last_start = state.retained() - (share - first_len);
            let (state, bytes) = operations
                .read_output(record, *pipe, last_start, share - first_len)
                .await?;
            let last = command_output::render_page(&state, last_start, &bytes, settled, true);
            let mut text = first.text;
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&format!(
                "[... {} retained bytes not shown; read them with read_command_output {}_offset={} ...]\n",
                last_start - first.next_offset,
                pipe.name(),
                first.next_offset
            ));
            text.push_str(&last.text);
            command_output::Page {
                text,
                next_offset: first.next_offset,
                binary: first.binary || last.binary,
            }
        } else {
            command_output::render_page(&state, *offset, &bytes, settled, false)
        };
        binary |= page.binary;
        more |= page.next_offset < state.retained();
        result.insert(pipe.name().into(), page.text.into());
        next_offsets.insert(pipe.name().into(), page.next_offset.into());
        retained.insert(pipe.name().into(), state.retained().into());
        omitted.insert(pipe.name().into(), state.omitted().into());
    }
    let truncated = omitted.values().any(|value| value.as_u64() > Some(0));
    result.insert("binary".into(), binary.into());
    result.insert("next_offsets".into(), next_offsets.into());
    result.insert("retained_bytes".into(), retained.into());
    result.insert("omitted_bytes".into(), omitted.into());
    result.insert("truncated".into(), truncated.into());
    result.insert("more".into(), more.into());
    Ok(Value::Object(result))
}
/// Reads one bounded text page of an owned command's retained output, per pipe.
///
/// Each pipe has its own offset because the pipes are spooled separately; `stream` limits the
/// page to one of them. The offsets are positions in the retained bytes, so the omitted gap
/// between head and tail takes no offsets and shows as a marker where the two meet.
async fn read_command_output(
    state: &ServerState,
    principal: &Principal,
    args: ReadCommandOutputArgs,
    id: &Value,
) -> Result<Value, McpError> {
    let record = owned_operation(state, principal, args.operation_id, id).await?;
    {
        let current = record.lock().await;
        recheck_operation_access(principal, &current, id)?;
    }
    let stdout = (Pipe::Stdout, args.stdout_offset);
    let stderr = (Pipe::Stderr, args.stderr_offset);
    let pipes = match args.stream {
        OutputSelection::Both => vec![stdout, stderr],
        OutputSelection::Stdout => vec![stdout],
        OutputSelection::Stderr => vec![stderr],
    };
    let limit = args.limit.clamp(MIN_PAGE_LIMIT, INLINE_OUTPUT_LIMIT);
    let output = output_fields(&state.mcp.operations, &record, &pipes, limit, false)
        .await
        .map_err(|error| op(format!("Failed reading retained output: {error:#}"), id))?;
    let mut result = {
        let current = record.lock().await;
        json!({"operation_id":current.id,"state":current.state,"termination":current.terminal})
    };
    merge(&mut result, output);
    Ok(result)
}
/// Routes cancellation to the underlying execution or transfer without claiming termination.
async fn cancel_operation(
    state: &ServerState,
    principal: &Principal,
    args: OperationArgs,
    id: &Value,
) -> Result<CancelOperationResult, McpError> {
    let record = owned_operation(state, principal, args.operation_id, id).await?;
    let mut current = record.lock().await;
    recheck_operation_access(principal, &current, id)?;
    if !matches!(
        current.state.as_str(),
        "admitted" | "running" | "canceling" | "unknown"
    ) {
        return Ok(CancelOperationResult {
            operation_id: current.id,
            cancellation_accepted: false,
            termination_acknowledged: true,
        });
    }
    current.cancel_requested = true;
    let operation_id = current.id;
    let kind = current.kind.clone();
    let remote_id = current.remote_id;
    let device = current.device_ids.first().cloned();
    drop(current);
    state
        .mcp
        .operations
        .update(&record)
        .await
        .map_err(|error| op(format!("Failed persisting cancellation: {error:#}"), id))?;
    let accepted = match (kind.as_str(), remote_id, device.as_deref()) {
        ("command", Some(remote), Some(device)) => state
            .agents
            .cancel_execution(
                AgentKey::new(principal.owner(), AgentId::unchecked(device)),
                RequestId::new(remote),
            )
            .await
            .map_err(|error| op(error.to_string(), id))?,
        ("copy" | "move", Some(remote), _) => state
            .router_ref
            .request(|reply| RouterMsg::CancelPublicTransfer {
                owner: principal.owner().to_string(),
                transfer_id: TransferId::new(remote),
                reply,
            })
            .await
            .is_ok_and(|result| result.is_ok()),
        _ => false,
    };
    let current = record.lock().await;
    Ok(CancelOperationResult {
        operation_id,
        cancellation_accepted: accepted,
        termination_acknowledged: matches!(
            current.state.as_str(),
            "canceled" | "completed" | "failed" | "timed_out" | "interrupted"
        ),
    })
}

/// Bounds remote directory serialization independently of agent result size.
async fn list_directory(
    state: &ServerState,
    principal: &Principal,
    args: PathArgs,
    id: &Value,
) -> Result<ListDirectoryResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesRead], &args.device_id, id).await?;
    let path = args.path.0;
    let call = Ls {
        path: Some(path.to_string()),
    };
    match state
        .agents
        .call(&agent_id, call)
        .await
        .map_err(|error| op(error.to_string(), id))?
    {
        LsResponse::Directory(mut result) => {
            let truncated = result.files.len() > MAX_DIRECTORY_ENTRIES;
            result.files.truncate(MAX_DIRECTORY_ENTRIES);
            Ok(ListDirectoryResult {
                path: result.path,
                entries: result.files,
                truncated,
            })
        }
        LsResponse::File(_) => Err(op("Path is not a directory", id)),
    }
}
/// Maps agent metadata to a credential-free path contract.
async fn stat_path(
    state: &ServerState,
    principal: &Principal,
    args: PathArgs,
    id: &Value,
) -> Result<StatPathResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesRead], &args.device_id, id).await?;
    let path = args.path.0;
    let result = state
        .agents
        .call(&agent_id, Metadata { path: path.clone() })
        .await
        .map_err(|error| op(error.to_string(), id))?;
    Ok(StatPathResult {
        path: result.path,
        size: result.file_size,
        is_file: result.is_file,
        is_directory: result.is_dir,
        mime_type: result.mime_type,
    })
}
/// Reads one inline file page and preserves an exact byte continuation offset.
async fn read_file(
    state: &ServerState,
    principal: &Principal,
    args: ReadFileArgs,
    id: &Value,
) -> Result<ReadFileResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesRead], &args.device_id, id).await?;
    let path = args.path.0;
    let offset = args.offset;
    let limit = args.limit.min(INLINE_FILE_LIMIT) as usize;
    let mut stream = OutputStream::open(
        &state.router_ref,
        agent_id,
        Command::RawDownload(request::RawDownload {
            expected_identity: None,
            path: path.clone(),
            range_start: Some(offset),
            // One byte past the page tells whether more content follows.
            range_end: Some(offset.saturating_add(limit as u64).saturating_add(1)),
        }),
        OutputStreamTracking::Download {
            path: path.clone(),
            total_bytes: limit as u64 + 1,
            full_size: None,
            resume_offset: Some(offset),
        },
    )
    .await
    .map_err(|error| op(error.to_string(), id))?;
    let page = stream
        .read_bounded(limit)
        .await
        .map_err(|error| op(error.0.message, id))?;
    // Dropping the stream cancels the agent if it still streams the look-ahead byte.
    drop(stream);
    let (bytes, more) = (page.data, page.overflowed);
    let next_offset = offset + bytes.len() as u64;
    let content = match args.encoding {
        ContentEncoding::Base64 => STANDARD.encode(&bytes),
        ContentEncoding::Text => String::from_utf8(bytes)
            .map_err(|_| invalid("Requested range is not valid UTF-8; use base64", id))?,
    };
    Ok(ReadFileResult {
        path,
        offset,
        next_offset,
        more,
        encoding: args.encoding,
        content,
    })
}
/// Sends bounded inline content through the shared streamed upload service.
async fn write_file(
    state: &ServerState,
    principal: &Principal,
    args: WriteFileArgs,
    id: &Value,
) -> Result<WriteFileResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesWrite], &args.device_id, id).await?;
    let path = args.path.0;
    let content = args.content.0;
    let bytes = match args.encoding {
        ContentEncoding::Base64 => STANDARD
            .decode(content)
            .map_err(|_| invalid("content is not valid base64", id))?,
        ContentEncoding::Text => content.into_bytes(),
    };
    if bytes.len() as u64 > INLINE_FILE_LIMIT {
        return Err(invalid(
            "Inline writes are limited to 65536 bytes; use `redoor remote cp` for larger files",
            id,
        ));
    }
    let command = Command::RawUpload(request::RawUpload {
        partial: None,
        path: path.clone(),
        on_existing: args.on_existing.into(),
        ownership: CreationOwnershipOptions::default(),
        executable: false,
        precondition: None,
    });
    let written = write_inline(state, agent_id, &path, command, &bytes)
        .await
        .map_err(|error| op(error.to_string(), id))?;
    Ok(WriteFileResult {
        path,
        bytes_written: written,
    })
}

/// Writes bounded inline bytes through the shared streamed upload and returns the bytes written.
async fn write_inline(
    state: &ServerState,
    agent_id: AgentKey,
    path: &str,
    command: Command,
    bytes: &[u8],
) -> Result<u64, ApiError> {
    let upload = AgentUpload::start(
        &state.router_ref,
        agent_id,
        command,
        path.to_string(),
        bytes.len() as u64,
    )
    .await?;
    let UploadStart::Ready(mut upload) = upload else {
        return Ok(0);
    };
    upload.send(bytes).await?;
    upload.finish().await
}

/// Authorizes both endpoints before admitting copy or move work idempotently.
///
/// Takes the arguments as sent, because they identify a repeated call: retry keys are kept
/// across upgrades, so the fingerprint must not depend on how the arguments are parsed.
async fn transfer(
    state: &ServerState,
    principal: &Principal,
    raw_args: &Map<String, Value>,
    id: &Value,
    is_move: bool,
) -> Result<Value, McpError> {
    // Parsed before the admission is recorded, because a rejected call must leave neither an
    // operation that never ends nor a retry key that keeps returning it.
    let args: TransferArgs = parse(raw_args, id)?;
    let (source_permissions, destination_permissions) = transfer_permissions(is_move);
    let source_id = authorize_device(
        state,
        principal,
        source_permissions,
        &args.source.device_id,
        id,
    )
    .await?;
    let destination_id = authorize_device(
        state,
        principal,
        destination_permissions,
        &args.destination.device_id,
        id,
    )
    .await?;
    let owner = owner(principal, id)?;
    let kind = if is_move { "move" } else { "copy" };
    let fingerprint = json!({"kind": kind, "arguments": raw_args}).to_string();
    let key = args.idempotency_key.as_deref();
    let _admission = if let Some(key) = key {
        Some(state.mcp.operations.lock_admission(owner, key).await)
    } else {
        None
    };
    if let Some(key) = key {
        match state
            .mcp
            .operations
            .idempotent_result(owner, key, &fingerprint)
            .await
        {
            Ok(Some(result)) => return Ok(result),
            Err(()) => {
                return Err(invalid(
                    "idempotency_key was already used with different arguments",
                    id,
                ));
            }
            Ok(None) => {}
        }
    }
    let record = state
        .mcp
        .operations
        .create(
            owner,
            vec![source_id.id.to_string(), destination_id.id.to_string()],
            kind,
        )
        .await
        .map_err(|error| {
            op(
                format!("Failed recording transfer admission: {error:#}"),
                id,
            )
        })?;
    let result = json_result(
        TransferResult {
            operation_id: record.lock().await.id,
            state: AdmittedState::Running,
        },
        id,
    )?;
    // Persist the reservation before remote work so an ambiguous admission cannot be repeated.
    if let Some(key) = key {
        state
            .mcp
            .operations
            .remember(owner, key.to_string(), fingerprint, result.clone())
            .await
            .map_err(|error| {
                op(
                    format!("Failed persisting idempotency record: {error:#}"),
                    id,
                )
            })?;
    }
    let spec = CopySpec {
        owner: principal.owner().to_string(),
        op: if is_move {
            CopyOperation::Move
        } else {
            CopyOperation::Copy
        },
        source: CopyEndpoint {
            agent: source_id.id,
            path: args.source.path.0,
        },
        dest: CopyEndpoint {
            agent: destination_id.id,
            path: args.destination.path.0,
        },
        on_existing: args.on_existing.into(),
        resume: args.resume,
        observe_terminal: true,
    };
    let (remote_id, terminal) = match state.transfers.start_copy(spec).await {
        Ok(StartedCopy {
            transfer_id,
            terminal: Some(terminal),
        }) => (transfer_id.0, terminal),
        Ok(StartedCopy { terminal: None, .. }) => {
            return Err(op("Transfer admission lost its terminal observer", id));
        }
        Err(error) => {
            let mut current = record.lock().await;
            current.state = "failed".to_string();
            current.terminal = Some(json!({"reason":"admission_failed","error":error.to_string()}));
            drop(current);
            let _ = state.mcp.operations.update(&record).await;
            // Keyed callers share the durable admission even when its remote start fails.
            return if key.is_some() {
                Ok(result)
            } else {
                Err(op("Transfer admission failed", id))
            };
        }
    };
    {
        let mut record = record.lock().await;
        record.remote_id = Some(remote_id);
        record.state = "running".to_string();
    }
    redoor_core::logging::spawn_in_user_scope(collect_transfer(
        state.mcp.operations.clone(),
        record.clone(),
        terminal,
    ));
    state
        .mcp
        .operations
        .update(&record)
        .await
        .map_err(|error| op(format!("Failed persisting transfer: {error:#}"), id))?;
    Ok(result)
}
/// Requires explicit deletion mode and recursive intent before mutation.
async fn delete_path(
    state: &ServerState,
    principal: &Principal,
    args: DeletePathArgs,
    id: &Value,
) -> Result<DeletePathResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesDelete], &args.device_id, id).await?;
    let path = args.path.0;
    if !args.recursive {
        let metadata = state
            .agents
            .call(&agent_id, Metadata { path: path.clone() })
            .await
            .map_err(|error| op(error.to_string(), id))?;
        if metadata.is_dir {
            return Err(invalid(
                "recursive must be true when deleting a directory",
                id,
            ));
        }
    }
    let deleted = if args.mode == DeleteMode::Trash {
        let call = Trash { path: path.clone() };
        state.agents.call(&agent_id, call).await
    } else {
        let call = RawDelete { path: path.clone() };
        state.agents.call(&agent_id, call).await
    };
    deleted.map_err(|error| op(error.to_string(), id))?;
    Ok(DeletePathResult {
        path,
        deleted: true,
    })
}
/// Creates one absolute directory through the same agent command used by REST.
async fn create_directory(
    state: &ServerState,
    principal: &Principal,
    args: PathArgs,
    id: &Value,
) -> Result<CreateDirectoryResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesWrite], &args.device_id, id).await?;
    let path = args.path.0;
    let call = CreateDirectory {
        path: path.clone(),
        ownership: CreationOwnershipOptions::default(),
    };
    state
        .agents
        .call(&agent_id, call)
        .await
        .map_err(|error| op(error.to_string(), id))?;
    Ok(CreateDirectoryResult {
        path,
        created: true,
    })
}
/// Runs the existing bounded platform-aware path search implementation.
async fn search_paths(
    state: &ServerState,
    principal: &Principal,
    args: SearchPathsArgs,
    id: &Value,
) -> Result<SearchPathsResult, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesRead], &args.device_id, id).await?;
    let search = AgentSearch::files(
        &state.router_ref,
        agent_id,
        args.root.0,
        FindRequest {
            query: args.query.0,
            timeout: search_seconds(args.timeout_seconds),
            include_hidden: args.include_hidden,
            respect_gitignore: args.respect_gitignore,
            case_sensitivity: args.case_sensitivity,
            directories_only: false,
        },
    )
    .await
    .map_err(|error| op(error.to_string(), id))?;
    let mut result = search
        .collect()
        .await
        .map_err(|error| op(error.to_string(), id))?;
    let omitted = result.results.len().saturating_sub(2000);
    result.results.truncate(2000);
    Ok(SearchPathsResult {
        matches: result.results,
        timed_out: result.timed_out,
        truncated: omitted > 0,
        omitted: omitted as u64,
        matching: "substring path/name matching using the connected agent's platform rules",
    })
}
/// Runs bounded grep while preserving regex, ignore, case, and context controls.
async fn search_contents(
    state: &ServerState,
    principal: &Principal,
    args: SearchContentsArgs,
    id: &Value,
) -> Result<ContentGrepResponse, McpError> {
    let agent_id = authorize_device(state, principal, &[FilesRead], &args.device_id, id).await?;
    let request = GrepRequest {
        query: args.query.0,
        timeout: search_seconds(args.timeout_seconds),
        include_hidden: args.include_hidden,
        respect_gitignore: args.respect_gitignore,
        fixed_string: args.fixed_string,
        case_sensitivity: args.case_sensitivity,
        before_context: args.before_context.min(MAX_GREP_CONTEXT_LINES),
        after_context: args.after_context.min(MAX_GREP_CONTEXT_LINES),
    };
    AgentSearch::contents(&state.router_ref, agent_id, args.root.0, request)
        .await
        .map_err(|error| op(error.to_string(), id))?
        .collect()
        .await
        .map_err(|error| op(error.to_string(), id))
}

/// Sets a managed device's desired state to running; the watchdog connects it later.
async fn start_managed_agent(
    state: &ServerState,
    principal: &Principal,
    args: DeviceArgs,
    id: &Value,
) -> Result<StartManagedAgentResult, McpError> {
    let (agent_id, watchdog) = managed_agent(state, principal, &args, id).await?;
    watchdog
        .start()
        .await
        .map_err(|error| op(error.to_string(), id))?;
    crate::http::agents::apply_managed_snapshot(state, agent_id.clone(), watchdog.snapshot())
        .await
        .map_err(|error| op(error.to_string(), id))?;
    Ok(StartManagedAgentResult {
        device_id: agent_id.id,
        accepted: true,
        poll_device: true,
    })
}

/// Stops a managed device and returns only after its cleanup finished.
async fn stop_managed_agent(
    state: &ServerState,
    principal: &Principal,
    args: DeviceArgs,
    id: &Value,
) -> Result<StopManagedAgentResult, McpError> {
    let (agent_id, watchdog) = managed_agent(state, principal, &args, id).await?;
    crate::http::agents::stop_managed_device(state, &agent_id, &watchdog)
        .await
        .map_err(|error| op(error.to_string(), id))?;
    crate::http::agents::apply_managed_snapshot(state, agent_id.clone(), watchdog.snapshot())
        .await
        .map_err(|error| op(error.to_string(), id))?;
    Ok(StopManagedAgentResult {
        device_id: agent_id.id,
        cleanup_complete: true,
    })
}

/// Resolves the supervisor of a managed device, rejecting devices whose agent runs elsewhere
/// and cannot be started or stopped from here.
async fn managed_agent(
    state: &ServerState,
    principal: &Principal,
    args: &DeviceArgs,
    id: &Value,
) -> Result<(AgentKey, WatchdogHandle), McpError> {
    let agent_id = authorize_device(state, principal, &[AgentsManage], &args.device_id, id).await?;
    let _snapshot = crate::http::agents::managed_agent_snapshot(state, &agent_id)
        .await
        .map_err(|error| op(error.to_string(), id))?;
    let watchdog = state
        .watchdog_registry
        .lookup(&agent_id.watchdog_key())
        .ok_or_else(|| op("Managed supervisor unavailable", id))?;
    Ok((agent_id, watchdog))
}
/// Rechecks the token's current permissions and scope rather than trusting admission-time
/// authority, so editing a token also limits access to the work it already started.
fn recheck_operation_access(
    principal: &Principal,
    record: &OperationRecord,
    id: &Value,
) -> Result<(), McpError> {
    match (record.kind.as_str(), record.device_ids.as_slice()) {
        ("command", [device]) => require(principal, &[CommandsExecute], device, id),
        (kind @ ("copy" | "move"), [source, destination]) => {
            let (source_permissions, destination_permissions) =
                transfer_permissions(kind == "move");
            require(principal, source_permissions, source, id)?;
            require(principal, destination_permissions, destination, id)
        }
        _ => Err(McpError::forbidden(
            "Operation is not accessible with this token",
            Some(id.clone()),
        )),
    }
}

/// Source and destination permissions of a copy or move: a move also removes the source.
fn transfer_permissions(is_move: bool) -> (&'static [Permission], &'static [Permission]) {
    if is_move {
        (&[FilesRead, FilesWrite, FilesDelete], &[FilesWrite])
    } else {
        (&[FilesRead], &[FilesWrite])
    }
}

/// Applies `Principal::require` to a device id stored in an operation record and reports
/// denial as an MCP error.
fn require(
    principal: &Principal,
    permissions: &[Permission],
    device: &str,
    id: &Value,
) -> Result<(), McpError> {
    principal
        .require(permissions, &AgentId::unchecked(device))
        .map_err(|error| McpError::denied(error, id))
}

/// Resolves an MCP device argument (a name or an id) and applies `Principal::require` to the
/// resolved id, so the scope check never sees a name that may now belong to another device.
async fn authorize_device(
    state: &ServerState,
    principal: &Principal,
    permissions: &[Permission],
    device: &NonemptyString,
    id: &Value,
) -> Result<AgentKey, McpError> {
    let owner = principal.owner();
    let agent_id = state
        .agents
        .resolve(owner, &device.0)
        .await
        .map_err(|error| op(error.to_string(), id))?;
    principal
        .require(permissions, &agent_id)
        .map_err(|error| McpError::denied(error, id))?;
    Ok(AgentKey::new(owner, agent_id))
}

/// The token that owns new operations; MCP only admits token principals.
fn owner(principal: &Principal, id: &Value) -> Result<Uuid, McpError> {
    principal
        .token_id()
        .ok_or_else(|| McpError::forbidden("MCP requires an access token", Some(id.clone())))
}

/// Provides uniform object validation for schema-driven dispatch.
fn object<'a>(
    value: &'a Value,
    name: &str,
    id: &Value,
) -> Result<&'a Map<String, Value>, McpError> {
    value
        .as_object()
        .ok_or_else(|| invalid(format!("{name} must be an object"), id))
}
/// Extracts a nonempty string while retaining the JSON-RPC request identifier.
fn string<'a>(object: &'a Map<String, Value>, key: &str, id: &Value) -> Result<&'a str, McpError> {
    object
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(format!("{key} must be a nonempty string"), id))
}
/// Constructs an argument error associated with this request.
fn invalid(message: impl Into<String>, id: &Value) -> McpError {
    McpError::invalid_params(message, Some(id.clone()))
}
/// Constructs a remote-operation error associated with this request.
fn op(message: impl Into<String>, id: &Value) -> McpError {
    McpError::operation(message, Some(id.clone()))
}
