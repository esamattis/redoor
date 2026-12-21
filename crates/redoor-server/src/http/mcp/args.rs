//! Typed arguments of the MCP tools. One struct both parses a call and generates the tool's
//! published input schema, so an option cannot be accepted without being advertised.
//!
//! The field comments are published as descriptions, so write them for the model that calls
//! the tool and keep them short: clients load the whole catalog. Comments on the structs
//! themselves are for maintainers and are not published (see `generated_schema`).

use std::collections::BTreeMap;

use redoor_protocol::api::{
    search::{CaseSensitivity, MAX_GREP_CONTEXT_LINES},
    transfers::{CopyExistingMode, ResumeMode},
};
use schemars::JsonSchema;
use serde::{
    Deserialize, Serialize,
    de::{DeserializeOwned, value::MapDeserializer},
};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::error::McpError;

/// Bounds the `hello` tool's echoed name so the greeting stays small.
pub(super) const MAX_NAME_LENGTH: usize = 64;
/// Keeps inline MCP reads and writes small; large local transfers belong to the remote CLI.
pub(super) const INLINE_FILE_LIMIT: u64 = 64 * 1024;
/// Bounds the command output one response carries, so a model's context is not flooded.
pub(super) const INLINE_OUTPUT_LIMIT: u64 = 64 * 1024;
/// Smallest output page per pipe, so a page always has room for a whole UTF-8 character.
pub(super) const MIN_PAGE_LIMIT: u64 = 4;
/// Default retention per command; it fits one inline response, so foreground output is
/// complete in the first result unless the caller asks to retain more.
const DEFAULT_OUTPUT_LIMIT: u64 = 64 * 1024;
/// Longest search a caller may request, so a scan cannot occupy an agent indefinitely.
const MAX_SEARCH_SECONDS: u64 = 60;

/// Parses the arguments of one call and names the offending argument on failure, so a model
/// can correct its own call.
///
/// A top-level `null` counts as an absent argument, because some clients send every optional
/// argument they know about.
pub(super) fn parse<T: DeserializeOwned>(
    args: &Map<String, Value>,
    id: &Value,
) -> Result<T, McpError> {
    let present = args
        .iter()
        .filter(|(_, value)| !value.is_null())
        .map(|(key, value)| (key.as_str(), value));
    serde_path_to_error::deserialize(MapDeserializer::new(present)).map_err(
        |error: serde_path_to_error::Error<serde_json::Error>| {
            let path = error.path().to_string();
            let message = match path.as_str() {
                // The whole argument object: the message itself names the missing argument.
                "." => error.inner().to_string(),
                _ => format!("{path}: {}", error.inner()),
            };
            McpError::invalid_params(message, Some(id.clone()))
        },
    )
}

/// A string that must carry something, so an empty argument fails here instead of matching
/// or naming everything later.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(try_from = "String")]
#[schemars(with = "String")]
pub(super) struct NonemptyString(pub(super) String);

impl TryFrom<String> for NonemptyString {
    type Error = &'static str;

    /// Checked while parsing, so the error names the argument.
    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.is_empty() {
            return Err("must be a nonempty string");
        }
        Ok(Self(value))
    }
}

/// An absolute remote path. The server remembers no working directory, so a relative path
/// has no meaning, and NUL cannot be part of a path.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(try_from = "String")]
#[schemars(with = "String")]
pub(super) struct AbsolutePath(pub(super) String);

impl TryFrom<String> for AbsolutePath {
    type Error = &'static str;

    /// Checked while parsing, so the error names the argument.
    fn try_from(value: String) -> Result<Self, Self::Error> {
        if !value.starts_with('/') || value.contains('\0') {
            return Err("path must be absolute and contain no NUL");
        }
        Ok(Self(value))
    }
}

/// Whether `run_command` waits for the command.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum RunMode {
    #[default]
    Foreground,
    Background,
}

/// Pipes one `read_command_output` page covers.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum OutputSelection {
    Stdout,
    Stderr,
    #[default]
    Both,
}

/// How file content is carried in JSON, which cannot hold arbitrary bytes.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum ContentEncoding {
    #[default]
    Text,
    Base64,
}

/// Conflict policy in MCP's own words. The aliases keep older callers working and stay
/// unpublished, so models learn one name per policy.
#[derive(Debug, Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum OnExisting {
    #[serde(alias = "create")]
    Error,
    #[serde(alias = "override")]
    Replace,
    Merge,
}

impl From<OnExisting> for CopyExistingMode {
    /// Maps to the policy the transfer and upload services share with REST.
    fn from(value: OnExisting) -> Self {
        match value {
            OnExisting::Error => Self::Error,
            OnExisting::Replace => Self::Override,
            OnExisting::Merge => Self::Merge,
        }
    }
}

/// Deletion must be spelled out, so there is no default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum DeleteMode {
    Trash,
    Permanent,
}

/// Arguments of `hello`. Unlike other tools it rejects unknown arguments, which makes it a
/// probe for how a client passes them.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct HelloArgs {
    #[schemars(length(min = 1, max = MAX_NAME_LENGTH))]
    pub(super) name: Option<String>,
}

/// For tools without arguments, so they still publish a generated schema.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct NoArgs {}

/// Arguments of the tools that act on a whole device.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct DeviceArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
}

/// Arguments of the tools that need only a path, and each side of a copy or move.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct PathArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    /// Absolute path
    pub(super) path: AbsolutePath,
}

/// Arguments of `run_command`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct RunCommandArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    #[schemars(length(min = 1))]
    pub(super) argv: Vec<String>,
    /// Absolute path
    pub(super) cwd: AbsolutePath,
    /// Extra environment variables
    #[serde(default)]
    pub(super) environment: BTreeMap<String, String>,
    /// Background returns an operation id at once
    #[serde(default)]
    pub(super) mode: RunMode,
    /// Bytes of output to retain, split evenly between stdout and stderr and each into head and tail
    #[serde(default = "default_output_limit")]
    pub(super) output_limit: u64,
    #[serde(default = "default_deadline_ms")]
    #[schemars(range(min = 1))]
    pub(super) deadline_ms: u64,
}

/// Arguments of the tools that act on an operation this token started.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct OperationArgs {
    #[schemars(with = "String")]
    pub(super) operation_id: Uuid,
}

/// Arguments of `read_command_output`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct ReadCommandOutputArgs {
    #[schemars(with = "String")]
    pub(super) operation_id: Uuid,
    /// Pipes to read
    #[serde(default)]
    pub(super) stream: OutputSelection,
    #[serde(default)]
    pub(super) stdout_offset: u64,
    #[serde(default)]
    pub(super) stderr_offset: u64,
    /// Bytes per call, shared by the requested pipes
    #[serde(default = "default_page_limit")]
    #[schemars(range(min = MIN_PAGE_LIMIT, max = INLINE_OUTPUT_LIMIT))]
    pub(super) limit: u64,
}

/// Arguments of `read_file`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct ReadFileArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    /// Absolute path
    pub(super) path: AbsolutePath,
    /// First byte to read; continue from the previous result's next_offset
    #[serde(default)]
    pub(super) offset: u64,
    /// Bytes to read
    #[serde(default = "default_file_limit")]
    #[schemars(range(max = INLINE_FILE_LIMIT))]
    pub(super) limit: u64,
    /// Encoding of the returned content; base64 is needed for bytes that are not UTF-8
    #[serde(default)]
    pub(super) encoding: ContentEncoding,
}

/// Arguments of `write_file`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct WriteFileArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    /// Absolute path
    pub(super) path: AbsolutePath,
    /// At most 65536 bytes after decoding
    pub(super) content: NonemptyString,
    /// Encoding of content
    #[serde(default)]
    pub(super) encoding: ContentEncoding,
    /// What to do when the path exists
    pub(super) on_existing: OnExisting,
}

/// Arguments of `copy_path` and `move_path`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct TransferArgs {
    pub(super) source: PathArgs,
    pub(super) destination: PathArgs,
    /// What to do when the destination exists
    pub(super) on_existing: OnExisting,
    /// Auto continues an interrupted copy; restart begins from zero
    #[serde(default)]
    pub(super) resume: ResumeMode,
    /// Repeating a call with the same key returns the first call's operation
    pub(super) idempotency_key: Option<String>,
}

/// Arguments of `delete_path`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct DeletePathArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    /// Absolute path
    pub(super) path: AbsolutePath,
    /// Trash is not available on every device
    pub(super) mode: DeleteMode,
    /// Must be true to delete a directory
    pub(super) recursive: bool,
}

/// Arguments of `search_paths`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct SearchPathsArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    /// Absolute path
    pub(super) root: AbsolutePath,
    pub(super) query: NonemptyString,
    #[serde(default)]
    pub(super) include_hidden: bool,
    #[serde(default = "default_true")]
    pub(super) respect_gitignore: bool,
    /// Smart ignores case until the query has an uppercase letter
    #[serde(default)]
    pub(super) case_sensitivity: CaseSensitivity,
    #[serde(default = "default_search_seconds")]
    #[schemars(range(min = 1, max = MAX_SEARCH_SECONDS))]
    pub(super) timeout_seconds: u64,
}

/// Arguments of `search_contents`.
#[derive(Debug, Deserialize, JsonSchema)]
pub(super) struct SearchContentsArgs {
    /// Device id (stable across renames) or current device name
    pub(super) device_id: NonemptyString,
    /// Absolute path
    pub(super) root: AbsolutePath,
    /// Regular expression, or literal text with fixed_string
    pub(super) query: NonemptyString,
    #[serde(default)]
    pub(super) fixed_string: bool,
    #[serde(default)]
    pub(super) include_hidden: bool,
    #[serde(default = "default_true")]
    pub(super) respect_gitignore: bool,
    /// Smart ignores case until the query has an uppercase letter
    #[serde(default)]
    pub(super) case_sensitivity: CaseSensitivity,
    /// Lines to return before each match
    #[serde(default)]
    #[schemars(range(max = MAX_GREP_CONTEXT_LINES))]
    pub(super) before_context: u64,
    /// Lines to return after each match
    #[serde(default)]
    #[schemars(range(max = MAX_GREP_CONTEXT_LINES))]
    pub(super) after_context: u64,
    #[serde(default = "default_search_seconds")]
    #[schemars(range(min = 1, max = MAX_SEARCH_SECONDS))]
    pub(super) timeout_seconds: u64,
}

/// Bounds a requested search time instead of rejecting it, as every numeric limit does.
pub(super) fn search_seconds(requested: u64) -> u64 {
    requested.clamp(1, MAX_SEARCH_SECONDS)
}

/// Serde takes defaults only from functions; this one keeps foreground output complete.
fn default_output_limit() -> u64 {
    DEFAULT_OUTPUT_LIMIT
}

/// Ends forgotten commands when the caller names no deadline.
fn default_deadline_ms() -> u64 {
    30_000
}

/// A page is as large as one response allows unless the caller wants less.
fn default_page_limit() -> u64 {
    INLINE_OUTPUT_LIMIT
}

/// A file read returns as much as one call allows unless the caller wants less.
fn default_file_limit() -> u64 {
    INLINE_FILE_LIMIT
}

/// Keeps an unbounded scan short unless the caller accepts waiting longer.
fn default_search_seconds() -> u64 {
    10
}

/// For options that are on unless a caller turns them off.
fn default_true() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Parses a JSON object literal and reduces a failure to the message the client sees.
    fn parsed<T: DeserializeOwned>(args: Value) -> Result<T, String> {
        parse(args.as_object().unwrap(), &json!(1)).map_err(|error| error.message)
    }

    /// Omitted and null options must behave the same, because some clients send every option.
    #[test]
    fn null_options_take_their_defaults() {
        for extra in [
            json!({}),
            json!({"offset": null, "limit": null, "encoding": null, "unknown": 1}),
        ] {
            let mut args = json!({"device_id": "a", "path": "/f"});
            args.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let args: ReadFileArgs = parsed(args).unwrap();
            assert_eq!((args.offset, args.limit), (0, INLINE_FILE_LIMIT));
            assert!(matches!(args.encoding, ContentEncoding::Text));
        }
    }

    /// Every failure has to name its argument, or a model cannot correct its call.
    #[test]
    fn errors_name_the_argument() {
        let read = |key: &str, value: Value| {
            let mut args = json!({"device_id": "a", "path": "/f"});
            args[key] = value;
            parsed::<ReadFileArgs>(args).unwrap_err()
        };
        for (key, value) in [
            ("device_id", json!("")),
            ("device_id", json!(null)),
            ("path", json!("relative")),
            ("path", json!("/nul\0")),
            ("limit", json!("10")),
            ("limit", json!(-1)),
            ("encoding", json!("hex")),
        ] {
            let message = read(key, value.clone());
            assert!(message.contains(key), "{key}={value}: {message}");
        }
        // Nested endpoints include the side, because both have the same fields.
        let message = parsed::<TransferArgs>(json!({
            "source": {"device_id": "a", "path": "/f"},
            "destination": {"device_id": "a", "path": "f"},
            "on_existing": "error"
        }))
        .unwrap_err();
        assert!(message.contains("destination.path"), "{message}");
    }

    /// The unpublished conflict names older callers use must keep their meaning.
    #[test]
    fn conflict_aliases_still_parse() {
        for (name, expected) in [
            ("error", CopyExistingMode::Error),
            ("create", CopyExistingMode::Error),
            ("replace", CopyExistingMode::Override),
            ("override", CopyExistingMode::Override),
            ("merge", CopyExistingMode::Merge),
        ] {
            let policy: OnExisting = serde_json::from_value(json!(name)).unwrap();
            assert_eq!(CopyExistingMode::from(policy), expected, "{name}");
        }
    }
}
