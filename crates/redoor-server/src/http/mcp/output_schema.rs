//! Output schemas of the MCP tools, so clients know the shape of `structuredContent` before
//! calling a tool.
//!
//! Clients may refuse a result that does not match its schema, so every field a tool returns
//! must be declared here with all the values it can have. The MCP test client in
//! `tests/mcp-client.ts` checks each result against the published schema. The schemas are kept
//! small, because clients load the whole catalog and some limit its size.

use redoor_protocol::api::agents::AgentConnectionStatus::{
    Connected, Disconnected, Starting, Stopped, Stopping,
};
use serde_json::{Map, Value, json};

/// Builds an object schema where every property is required except the `optional` ones, so a
/// property cannot be left out of `required` by accident.
///
/// Objects stay open to unknown properties: clients cache schemas, and a field added later
/// must not make them reject results.
fn object(properties: Value, optional: &[&str]) -> Value {
    let required = properties
        .as_object()
        .into_iter()
        .flat_map(Map::keys)
        .filter(|key| !optional.contains(&key.as_str()))
        .collect::<Vec<_>>();
    json!({"type":"object","required":required,"properties":properties})
}

/// Schema of a required string, the most common field.
fn text() -> Value {
    json!({"type":"string"})
}

/// Schema of a byte count, offset, id or other whole number.
fn integer() -> Value {
    json!({"type":"integer"})
}

/// Schema of a flag.
fn boolean() -> Value {
    json!({"type":"boolean"})
}

/// Schema of a list with one kind of item.
fn array(items: Value) -> Value {
    json!({"type":"array","items":items})
}

/// Schema of a string limited to known values.
fn one_of(values: Value) -> Value {
    json!({"type":"string","enum":values})
}

/// Kind of a listed or found path; agents report symlinks as what they point to.
fn entry_type() -> Value {
    one_of(json!(["directory", "file"]))
}

/// Every state an operation record can have.
fn operation_state() -> Value {
    one_of(json!([
        "admitted",
        "running",
        "canceling",
        "completed",
        "failed",
        "canceled",
        "timed_out",
        "interrupted",
        "unknown"
    ]))
}

/// How a command ended, as reported by the agent (`ExecEvent` without its output variants).
fn command_terminations() -> Vec<Value> {
    vec![
        object(
            json!({
                "type": one_of(json!(["exit"])),
                "code": {"type":["integer","null"]},
                "signal": {"type":["integer","null"]},
            }),
            &[],
        ),
        object(
            json!({"type": one_of(json!(["timed_out", "canceled"]))}),
            &[],
        ),
        object(
            json!({"type": one_of(json!(["error"])), "message": text()}),
            &[],
        ),
    ]
}

/// Why the server itself ended an operation, for any kind of operation.
fn server_termination() -> Value {
    object(
        json!({
            "reason": one_of(json!([
                "admission_failed",
                "invalid_output",
                "server_restarted_before_terminal_acknowledgement"
            ])),
            "error": text(),
        }),
        &["error"],
    )
}

/// Outcome of a copy or move.
fn transfer_termination() -> Value {
    object(
        json!({
            "transferred_bytes": integer(),
            "total_bytes": integer(),
            "error": {"type":["string","null"]},
            "atomic": boolean(),
        }),
        &[],
    )
}

/// Outcomes of any kind of operation. `read_command_output` accepts any owned operation id,
/// so it can also return a copy's or move's outcome.
fn operation_terminations() -> Vec<Value> {
    let mut outcomes = command_terminations();
    outcomes.push(transfer_termination());
    outcomes
}

/// Schema of `termination`: null until the operation ended, then one of `outcomes`.
fn termination(outcomes: Vec<Value>) -> Value {
    let mut variants = vec![json!({"type":"null"})];
    variants.extend(outcomes);
    variants.push(server_termination());
    json!({"anyOf":variants})
}

/// Schema of a per-pipe byte count; the `optional` pipes are left out when not requested.
fn per_pipe(optional: &[&str]) -> Value {
    object(json!({"stdout":integer(),"stderr":integer()}), optional)
}

/// A device as `device_json` reduces it.
fn device() -> Value {
    object(
        json!({
            "device_id": text(),
            "display_name": text(),
            "status": one_of(json!([Stopped, Stopping, Starting, Connected, Disconnected])),
            "managed": boolean(),
            "default_working_directory": {"type":["string","null"]},
            "supported_features": object(
                json!({"trash":boolean(),"trash_restore":boolean()}),
                &[],
            ),
        }),
        &[],
    )
}

/// Output of `hello`.
pub(super) fn hello() -> Value {
    object(json!({"greeting":text()}), &[])
}

/// Output of `list_devices`.
pub(super) fn list_devices() -> Value {
    object(json!({"devices":array(device())}), &[])
}

/// Output of `get_device`.
pub(super) fn get_device() -> Value {
    object(json!({"device":device()}), &[])
}

/// Output of `run_command`. One flat object covers both modes, because tool output schemas
/// must have an object at the root and many clients do not read a union there.
pub(super) fn run_command() -> Value {
    let mut schema = object(
        json!({
            "operation_id": text(),
            "kind": one_of(json!(["command"])),
            "state": operation_state(),
            "termination": termination(command_terminations()),
            "cancel_requested": boolean(),
            "stdout": text(),
            "stderr": text(),
            "binary": boolean(),
            "next_offsets": per_pipe(&[]),
            "retained_bytes": per_pipe(&[]),
            "omitted_bytes": per_pipe(&[]),
            "truncated": boolean(),
            "more": boolean(),
        }),
        &[
            "kind",
            "termination",
            "cancel_requested",
            "stdout",
            "stderr",
            "binary",
            "next_offsets",
            "retained_bytes",
            "omitted_bytes",
            "truncated",
            "more",
        ],
    );
    schema["description"] =
        "Background mode returns only operation_id and state; foreground returns every field"
            .into();
    schema
}

/// Output of `get_operation`.
pub(super) fn get_operation() -> Value {
    let mut schema = object(
        json!({
            "operation_id": text(),
            "kind": one_of(json!(["command", "copy", "move"])),
            "state": operation_state(),
            "termination": termination(operation_terminations()),
            "cancel_requested": boolean(),
            "retained_bytes": per_pipe(&[]),
            "omitted_bytes": per_pipe(&[]),
            "truncated": boolean(),
        }),
        &["retained_bytes", "omitted_bytes", "truncated"],
    );
    schema["description"] =
        "retained_bytes, omitted_bytes and truncated are present only for commands".into();
    schema
}

/// Output of `read_command_output`.
pub(super) fn read_command_output() -> Value {
    let pipes = ["stdout", "stderr"];
    let mut schema = object(
        json!({
            "operation_id": text(),
            "state": operation_state(),
            "termination": termination(operation_terminations()),
            "stdout": text(),
            "stderr": text(),
            "binary": boolean(),
            "next_offsets": per_pipe(&pipes),
            "retained_bytes": per_pipe(&pipes),
            "omitted_bytes": per_pipe(&pipes),
            "truncated": boolean(),
            "more": boolean(),
        }),
        &pipes,
    );
    schema["description"] = "A pipe that was not requested is left out everywhere".into();
    schema
}

/// Output of `cancel_operation`.
pub(super) fn cancel_operation() -> Value {
    object(
        json!({
            "operation_id": text(),
            "cancellation_accepted": boolean(),
            "termination_acknowledged": boolean(),
        }),
        &[],
    )
}

/// Output of `list_directory`; the entries are serialized `LsEntry` values.
pub(super) fn list_directory() -> Value {
    object(
        json!({
            "path": text(),
            "entries": array(object(
                json!({
                    "name": text(),
                    "type": entry_type(),
                    "size": integer(),
                    "owner": {"type":["string","null"]},
                    "group": {"type":["string","null"]},
                    "uid": integer(),
                    "gid": integer(),
                    "modified_at": {"type":"integer","description":"Unix seconds"},
                }),
                &[],
            )),
            "truncated": boolean(),
        }),
        &[],
    )
}

/// Output of `stat_path`.
pub(super) fn stat_path() -> Value {
    object(
        json!({
            "path": text(),
            "size": integer(),
            "is_file": boolean(),
            "is_directory": boolean(),
            "mime_type": text(),
        }),
        &[],
    )
}

/// Output of `read_file`.
pub(super) fn read_file() -> Value {
    object(
        json!({
            "path": text(),
            "offset": integer(),
            "next_offset": integer(),
            "more": boolean(),
            "encoding": one_of(json!(["text", "base64"])),
            "content": text(),
        }),
        &[],
    )
}

/// Output of `write_file`.
pub(super) fn write_file() -> Value {
    object(json!({"path":text(),"bytes_written":integer()}), &[])
}

/// Output of `copy_path` and `move_path`, which only admit the work.
pub(super) fn transfer() -> Value {
    object(
        json!({"operation_id":text(),"state":one_of(json!(["running"]))}),
        &[],
    )
}

/// Output of `delete_path`.
pub(super) fn delete_path() -> Value {
    object(json!({"path":text(),"deleted":boolean()}), &[])
}

/// Output of `create_directory`.
pub(super) fn create_directory() -> Value {
    object(json!({"path":text(),"created":boolean()}), &[])
}

/// Output of `search_paths`; the matches are serialized `FileSearchEntry` values.
pub(super) fn search_paths() -> Value {
    object(
        json!({
            "matches": array(object(
                json!({
                    "name": text(),
                    "path": text(),
                    "type": entry_type(),
                    "score": {"type":"integer","description":"Higher is better"},
                }),
                &[],
            )),
            "timed_out": boolean(),
            "truncated": boolean(),
            "omitted": integer(),
            "matching": text(),
        }),
        &[],
    )
}

/// Output of `search_contents`, a serialized `ContentGrepResponse`.
pub(super) fn search_contents() -> Value {
    let context = array(object(
        json!({"line_number":integer(),"line":text(),"line_truncated":boolean()}),
        &[],
    ));
    object(
        json!({
            "results": array(object(
                json!({
                    "path": text(),
                    "line_number": integer(),
                    "line": text(),
                    "line_truncated": boolean(),
                    "before_context": context,
                    "after_context": context,
                }),
                &[],
            )),
            "timed_out": boolean(),
            "cancelled": boolean(),
            "truncated": boolean(),
            "omitted_long_lines": integer(),
            "duration_ms": integer(),
        }),
        &[],
    )
}

/// Output of `start_managed_agent`.
pub(super) fn start_managed_agent() -> Value {
    object(
        json!({"device_id":text(),"accepted":boolean(),"poll_device":boolean()}),
        &[],
    )
}

/// Output of `stop_managed_agent`.
pub(super) fn stop_managed_agent() -> Value {
    object(
        json!({"device_id":text(),"cleanup_complete":boolean()}),
        &[],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use redoor_protocol::{api::agents::AgentConnectionStatus, wire::exec::ExecEvent};

    /// A new device status must be added to the schema, or clients reject such devices. The
    /// match has no wildcard, so a new variant stops this test from compiling.
    #[test]
    fn device_status_lists_every_connection_status() {
        let count = match AgentConnectionStatus::Stopped {
            Stopped | Stopping | Starting | Connected | Disconnected => 5,
        };
        let schema = device();
        let values = schema["properties"]["status"]["enum"].as_array().unwrap();
        // The schema offers as many values as the enum has variants.
        assert_eq!(values.len(), count);
    }

    /// The rare agent outcomes are hard to cause in integration tests, so their serialized
    /// fields are compared with the schema here.
    #[test]
    fn command_terminations_match_the_exec_events() {
        let schemas = command_terminations();
        // No wildcard, so a new terminal event stops this test from compiling until it is
        // added to the list below and to the schema.
        let terminal = |event: &ExecEvent| match event {
            ExecEvent::Stdout { .. } | ExecEvent::Stderr { .. } => false,
            ExecEvent::Exit { .. }
            | ExecEvent::TimedOut
            | ExecEvent::Canceled
            | ExecEvent::Error { .. } => true,
        };
        for event in [
            ExecEvent::Exit {
                code: Some(0),
                signal: None,
            },
            ExecEvent::TimedOut,
            ExecEvent::Canceled,
            ExecEvent::Error {
                message: "failed".into(),
            },
        ] {
            assert!(terminal(&event));
            let value = serde_json::to_value(event).unwrap();
            let schema = schemas
                .iter()
                .find(|schema| {
                    schema["properties"]["type"]["enum"]
                        .as_array()
                        .unwrap()
                        .contains(&value["type"])
                })
                .unwrap_or_else(|| panic!("no termination schema for {value}"));
            let declared = schema["properties"].as_object().unwrap();
            // The declared fields are exactly the ones the event serializes to.
            assert!(
                declared.keys().eq(value.as_object().unwrap().keys()),
                "{value} does not match {schema}"
            );
        }
    }
}
