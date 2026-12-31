//! What the agent changes in the JSON-RPC traffic between a window and a language server.
//!
//! The server outlives the windows, but LSP allows one client and one handshake. The agent
//! is therefore the client: it initializes the server, answers the server's own requests and
//! presents the initialized server to each window as if it were new. This module is that
//! logic without any I/O, so every rule can be tested on plain messages.
//!
//! Message contents are passed through unparsed and never judged by their document: a window
//! follows definitions into dependencies outside the project root.

use super::activity::ActivityTracker;
use super::diagnostics::{DiagnosticsQuery, DiagnosticsReport};
use super::framing::to_line;
use super::logs::{MAX_LINE_BYTES, truncate};
use bytes::Bytes;
use redoor_protocol::api::language_servers::LanguageServerActivity;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

/// JSON-RPC error codes the agent answers with or reacts to.
const METHOD_NOT_FOUND: i32 = -32601;
const SERVER_NOT_INITIALIZED: i32 = -32002;
const CONTENT_MODIFIED: i32 = -32801;
const SERVER_CANCELLED: i32 = -32802;
/// `window/logMessage` types up to this one are errors and warnings.
const LOG_TYPE_WARNING: i64 = 2;

/// Documents the attached window has open, by URI, with their latest version.
pub(crate) type Documents = BTreeMap<String, i64>;

/// The top level of any JSON-RPC message, borrowing what is passed on as it is.
#[derive(Deserialize)]
struct Envelope<'a> {
    #[serde(borrow)]
    id: Option<&'a RawValue>,
    #[serde(borrow)]
    method: Option<Cow<'a, str>>,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
    #[serde(borrow)]
    result: Option<&'a RawValue>,
    #[serde(borrow)]
    error: Option<&'a RawValue>,
}

/// Version every message has to name.
const JSONRPC_VERSION: &str = "2.0";

/// A request or notification to encode. Built from types so that escaping and the members
/// every message needs are not repeated in handwritten JSON.
#[derive(Serialize)]
struct Call<'a, P> {
    jsonrpc: &'static str,
    /// Only requests have one; the agent chooses it.
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u64>,
    method: &'a str,
    /// Some servers refuse a null `params`, which means the same as leaving it out.
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<P>,
}

/// A successful response to encode. The id is raw because the asking side chose its form.
#[derive(Serialize)]
struct SuccessResponse<'a, R> {
    jsonrpc: &'static str,
    id: &'a RawValue,
    /// Null when there is nothing to say: a success must have this member.
    result: R,
}

/// A failed response to encode, separate because it must not have a `result`.
#[derive(Serialize)]
struct ErrorResponse<'a, E> {
    jsonrpc: &'static str,
    id: &'a RawValue,
    error: E,
}

/// The error of a response the agent refuses itself.
#[derive(Serialize)]
struct Refusal<'a> {
    code: i32,
    message: &'a str,
}

/// Parameters of the `textDocument/publishDiagnostics` the agent sends to the window.
#[derive(Serialize)]
struct PublishDiagnosticsParams<'a> {
    uri: &'a str,
    version: i64,
    /// Redoor's own addition: it lets the window keep what the server pushed beside the
    /// answer, since rust-analyzer leaves the problems `cargo check` found out of its answers.
    pulled: bool,
    /// Passed through unparsed, because there can be thousands of them.
    diagnostics: &'a RawValue,
}

/// The document a `textDocument/did*` notification is about.
#[derive(Deserialize)]
struct DocumentParams {
    #[serde(rename = "textDocument")]
    text_document: DocumentIdentifier,
}

/// Identifier and, where the method has one, version of a document. The parameters of
/// `textDocument/publishDiagnostics` have both at their top level too.
#[derive(Deserialize)]
struct DocumentIdentifier {
    uri: String,
    version: Option<i64>,
}

/// Who waits for the answer to a request the server got from the agent.
enum Pending {
    /// The window, under the id it chose.
    Window {
        id: Box<RawValue>,
    },
    Initialize,
    Shutdown,
    Diagnostics(DiagnosticsQuery),
}

/// What handling one message from the window leads to.
#[derive(Debug, Default)]
pub(crate) struct WindowStep {
    pub(crate) to_server: Option<Bytes>,
    pub(crate) to_window: Option<Bytes>,
    /// Someone works with the server, as opposed to merely being attached to it.
    pub(crate) used: bool,
    /// The document whose text changed, appeared or went away.
    pub(crate) changed: Option<String>,
}

/// What handling one message from the server leads to.
#[derive(Debug, Default)]
pub(crate) struct ServerStep {
    pub(crate) to_server: Option<Bytes>,
    pub(crate) to_window: Option<Bytes>,
    /// What `to_window` reports, when it is about diagnostics.
    pub(crate) report: Option<DiagnosticsReport>,
    pub(crate) signal: Option<ServerSignal>,
}

/// Something in a server message the session acts on itself.
#[derive(Debug)]
pub(crate) enum ServerSignal {
    /// The handshake is complete.
    Initialized {
        version: Option<String>,
    },
    InitializeFailed {
        message: String,
    },
    ShutdownAnswered,
    /// Text for the log.
    Log(String),
    /// The server started, continued or ended some work.
    ActivityChanged {
        /// A health problem for the log.
        problem: Option<String>,
    },
    /// Diagnostics answered earlier may be outdated.
    RefreshDiagnostics,
    Diagnostics {
        query: DiagnosticsQuery,
        /// JSON array of diagnostics, `None` when the server could not answer.
        items: Option<Box<RawValue>>,
        /// The server asks for the same question again.
        retry: bool,
    },
}

/// Protocol state of one server run.
pub(crate) struct Proxy {
    root: String,
    /// User settings: an object or null.
    settings: Value,
    /// Section names under which this server asks for its own settings.
    settings_sections: Vec<String>,
    /// Whether the server advertised pull diagnostics (`capabilities.diagnosticProvider`).
    pulls_diagnostics: bool,
    next_id: u64,
    pending: HashMap<u64, Pending>,
    /// The server's `initialize` result, kept to answer every window's own handshake.
    initialize_result: Option<Box<RawValue>>,
    /// Id of the window's `initialize` request that came before the server was ready.
    waiting_initialize: Option<Box<RawValue>>,
    documents: Documents,
    activity: ActivityTracker,
}

impl Proxy {
    /// Prepares the traffic of a server that runs in `root`.
    pub(crate) fn new(root: String, settings: Value, settings_sections: Vec<String>) -> Self {
        Self {
            root,
            settings,
            settings_sections,
            pulls_diagnostics: false,
            next_id: 0,
            pending: HashMap::new(),
            initialize_result: None,
            waiting_initialize: None,
            documents: Documents::new(),
            activity: ActivityTracker::default(),
        }
    }

    /// Documents the window has open.
    pub(crate) fn documents(&self) -> &Documents {
        &self.documents
    }

    /// What the server is working on.
    pub(crate) fn activity(&self) -> Option<LanguageServerActivity> {
        self.activity.current()
    }

    /// Whether the window waits for the handshake; it has nothing useful to say before.
    pub(crate) fn window_waits(&self) -> bool {
        self.waiting_initialize.is_some()
    }

    /// Whether the server advertised pull diagnostics (`diagnosticProvider`) and should be
    /// asked after document changes instead of relying on pushed diagnostics alone.
    pub(crate) fn pulls_diagnostics(&self) -> bool {
        self.pulls_diagnostics
    }

    /// Builds the agent's own `initialize`, the first message of every server.
    ///
    /// The capabilities are those of the browser's client, because its features are what the
    /// answers end up in. Pull diagnostics and `serverStatusNotification` are always offered
    /// so behavior is driven by what the server advertises rather than a hardcoded server kind.
    pub(crate) fn initialize(&mut self) -> Bytes {
        let capabilities = json!({
            "general": {
                "positionEncodings": ["utf-16"],
                "markdown": {"parser": "marked"},
            },
            "textDocument": {
                "synchronization": {"didSave": true},
                "publishDiagnostics": {"versionSupport": true},
                "diagnostic": {"relatedDocumentSupport": false},
                "completion": {
                    "completionItem": {
                        "snippetSupport": true,
                        "documentationFormat": ["markdown", "plaintext"],
                        "insertReplaceSupport": false,
                    },
                    "completionList": {
                        "itemDefaults": ["commitCharacters", "editRange", "insertTextFormat"],
                    },
                    "contextSupport": true,
                },
                "hover": {"contentFormat": ["markdown", "plaintext"]},
                "signatureHelp": {
                    "contextSupport": true,
                    "signatureInformation": {
                        "documentationFormat": ["markdown", "plaintext"],
                        "parameterInformation": {"labelOffsetSupport": true},
                        "activeParameterSupport": true,
                    },
                },
                "definition": {"linkSupport": false},
                "references": {},
            },
            "window": {"showMessage": {}, "workDoneProgress": true},
            "workspace": {
                "configuration": true,
                "workspaceFolders": true,
                "diagnostics": {"refreshSupport": true},
            },
            "experimental": {"serverStatusNotification": true},
        });
        let folder = self.workspace_folder();
        let mut params = json!({
            "processId": std::process::id(),
            "clientInfo": {"name": "redoor"},
            "rootUri": folder["uri"],
            "workspaceFolders": [folder],
            "capabilities": capabilities,
        });
        let options = self.own_settings();
        if options.is_object() {
            params["initializationOptions"] = options.clone();
        }
        self.request("initialize", Some(params), Pending::Initialize)
    }

    /// Asks the server to prepare for its exit.
    pub(crate) fn shutdown(&mut self) -> Bytes {
        self.request("shutdown", None::<Value>, Pending::Shutdown)
    }

    /// Asks for the diagnostics of one open document.
    pub(crate) fn diagnostics(&mut self, query: DiagnosticsQuery) -> Bytes {
        let params = json!({"textDocument": {"uri": query.uri}});
        self.request(
            "textDocument/diagnostic",
            Some(params),
            Pending::Diagnostics(query),
        )
    }

    /// The project root as the server's only workspace folder.
    fn workspace_folder(&self) -> Value {
        let uri = file_uri(Path::new(&self.root)).unwrap_or_default();
        let name = self.root.rsplit('/').next().unwrap_or_default();
        json!({"uri": uri, "name": name})
    }

    /// Encodes a request under a fresh id and remembers who waits for its answer.
    fn request(&mut self, method: &str, params: Option<impl Serialize>, pending: Pending) -> Bytes {
        self.next_id += 1;
        let id = self.next_id;
        self.pending.insert(id, pending);
        call(Some(id), method, params).into()
    }

    /// Handles one message from the attached window; `None` when it is not JSON-RPC.
    pub(crate) fn window_message(&mut self, message: &Bytes) -> Option<WindowStep> {
        let envelope: Envelope<'_> = serde_json::from_slice(message).ok()?;
        // A window never gets requests, so it has nothing to answer.
        let method = envelope.method?;
        let params = envelope.params;
        let mut step = WindowStep::default();
        if let Some(id) = envelope.id {
            match (&*method, &self.initialize_result) {
                ("initialize", Some(result)) => {
                    step.to_window = Some(to_line(&response(id, result)));
                }
                ("initialize", None) => self.waiting_initialize = Some(id.to_owned()),
                // The window only ends its own attachment, not the server.
                ("shutdown", _) => {
                    step.to_window = Some(to_line(&response(id, ())));
                }
                (_, None) => {
                    let error = refusal(id, SERVER_NOT_INITIALIZED, "The server is starting");
                    step.to_window = Some(to_line(&error));
                }
                (method, Some(_)) => {
                    step.used = true;
                    let pending = Pending::Window { id: id.to_owned() };
                    step.to_server = Some(self.request(method, params, pending));
                }
            }
            return Some(step);
        }
        if matches!(&*method, "initialized" | "exit") || self.initialize_result.is_none() {
            return Some(step);
        }
        if method == "$/cancelRequest" {
            step.to_server = self.cancel(params);
            return Some(step);
        }
        step.used = matches!(
            &*method,
            "textDocument/didOpen" | "textDocument/didChange" | "textDocument/didSave"
        );
        step.changed = self.track_document(&method, params);
        step.to_server = Some(message.clone());
        Some(step)
    }

    /// Whether the window has the file open. It ignores diagnostics of all others.
    fn is_open(&self, path: &Path) -> bool {
        self.documents
            .keys()
            .any(|uri| file_path(uri).as_deref() == Some(path))
    }

    /// Follows which documents are open; returns the one whose text changed.
    fn track_document(&mut self, method: &str, params: Option<&RawValue>) -> Option<String> {
        if !matches!(
            method,
            "textDocument/didOpen" | "textDocument/didChange" | "textDocument/didClose"
        ) {
            return None;
        }
        let DocumentIdentifier { uri, version } =
            serde_json::from_str::<DocumentParams>(params?.get())
                .ok()?
                .text_document;
        if method == "textDocument/didClose" {
            self.documents.remove(&uri);
        } else {
            self.documents
                .insert(uri.clone(), version.unwrap_or_default());
        }
        Some(uri)
    }

    /// Rewrites a cancel to the id the server knows; a request that was already answered
    /// needs none.
    fn cancel(&self, params: Option<&RawValue>) -> Option<Bytes> {
        /// The request a `$/cancelRequest` names.
        #[derive(Deserialize)]
        struct CancelParams<'a> {
            #[serde(borrow)]
            id: &'a RawValue,
        }
        let canceled = serde_json::from_str::<CancelParams<'_>>(params?.get()).ok()?;
        self.pending.iter().find_map(|(server_id, pending)| {
            matches!(pending, Pending::Window { id } if id.get() == canceled.id.get())
                .then(|| cancel_notification(*server_id))
        })
    }

    /// Forgets the window and returns what makes the server forget it too: its open
    /// questions are canceled and its documents closed, wherever they are. Without that the
    /// server would keep unsaved text as the truth for the next window.
    pub(crate) fn detach(&mut self) -> Vec<Bytes> {
        self.waiting_initialize = None;
        let mut messages = Vec::new();
        self.pending.retain(|id, pending| {
            let ours = matches!(pending, Pending::Initialize | Pending::Shutdown);
            if !ours {
                messages.push(cancel_notification(*id));
            }
            ours
        });
        messages.extend(std::mem::take(&mut self.documents).into_keys().map(|uri| {
            notification(
                "textDocument/didClose",
                Some(&json!({"textDocument": {"uri": uri}})),
            )
        }));
        messages
    }

    /// Handles one message from the server; `None` when it is not JSON-RPC.
    pub(crate) fn server_message(&mut self, message: &Bytes) -> Option<ServerStep> {
        let envelope: Envelope<'_> = serde_json::from_slice(message).ok()?;
        let step = match (envelope.method, envelope.id) {
            (Some(method), Some(id)) => self.answer(&method, id, envelope.params),
            (Some(method), None) => self.notified(&method, envelope.params, message),
            (None, Some(id)) => {
                let id = id.get().parse().ok()?;
                match self.pending.remove(&id) {
                    Some(pending) => self.answered(pending, envelope.result, envelope.error),
                    // The window that asked is gone.
                    None => ServerStep::default(),
                }
            }
            (None, None) => return None,
        };
        Some(step)
    }

    /// Delivers the server's answer to whoever asked.
    fn answered(
        &mut self,
        pending: Pending,
        result: Option<&RawValue>,
        error: Option<&RawValue>,
    ) -> ServerStep {
        let mut step = ServerStep::default();
        match pending {
            Pending::Window { id } => {
                let answer = match error {
                    Some(error) => error_response(&id, error),
                    None => response(&id, result),
                };
                step.to_window = Some(to_line(&answer));
            }
            Pending::Initialize => return self.initialized(result, error),
            Pending::Shutdown => step.signal = Some(ServerSignal::ShutdownAnswered),
            Pending::Diagnostics(query) => {
                /// The part of a diagnostics report that is published.
                #[derive(Deserialize)]
                struct Report<'a> {
                    #[serde(borrow)]
                    items: &'a RawValue,
                }
                let items = result
                    .and_then(|result| serde_json::from_str::<Report<'_>>(result.get()).ok())
                    .map(|report| report.items.to_owned());
                let retry = error.is_some_and(|error| {
                    matches!(error_parts(error).0, SERVER_CANCELLED | CONTENT_MODIFIED)
                });
                step.signal = Some(ServerSignal::Diagnostics {
                    query,
                    items,
                    retry,
                });
            }
        }
        step
    }

    /// Completes the agent's handshake and the one of a window that attached meanwhile.
    fn initialized(&mut self, result: Option<&RawValue>, error: Option<&RawValue>) -> ServerStep {
        /// The part of an `initialize` result inspected by the agent.
        #[derive(Deserialize)]
        struct InitializeResult {
            #[serde(rename = "serverInfo")]
            server_info: Option<ServerInfo>,
            capabilities: Option<ServerCapabilities>,
        }
        /// Name and version of a server.
        #[derive(Deserialize)]
        struct ServerInfo {
            version: Option<String>,
        }
        /// Capabilities the agent acts on itself.
        #[derive(Deserialize)]
        struct ServerCapabilities {
            #[serde(rename = "diagnosticProvider")]
            diagnostic_provider: Option<Value>,
        }

        let Some(result) = result.filter(|_| error.is_none()) else {
            let message = error.map_or_else(String::new, |error| bounded(&error_parts(error).1));
            return ServerStep {
                signal: Some(ServerSignal::InitializeFailed { message }),
                ..Default::default()
            };
        };
        let parsed = serde_json::from_str::<InitializeResult>(result.get()).ok();
        self.pulls_diagnostics = parsed
            .as_ref()
            .and_then(|result| result.capabilities.as_ref())
            .and_then(|caps| caps.diagnostic_provider.as_ref())
            .is_some_and(|provider| provider.is_object() || provider.as_bool() == Some(true));
        let version = parsed
            .and_then(|result| result.server_info)
            .and_then(|info| info.version)
            .map(|version| bounded(&version));
        let to_window = self
            .waiting_initialize
            .take()
            .map(|id| to_line(&response(&id, result)));
        self.initialize_result = Some(result.to_owned());
        ServerStep {
            to_server: Some(notification("initialized", Some(&json!({})))),
            to_window,
            report: None,
            signal: Some(ServerSignal::Initialized { version }),
        }
    }

    /// Answers a request of the server. Windows come and go, so none of them could be relied
    /// on to answer, and everything asked here is known to the agent.
    fn answer(&self, method: &str, id: &RawValue, params: Option<&RawValue>) -> ServerStep {
        let mut step = ServerStep::default();
        let result = match method {
            "workspace/configuration" => self.configuration(params),
            "workspace/workspaceFolders" => json!([self.workspace_folder()]),
            // Edits belong to the editor's own buffers and undo history.
            "workspace/applyEdit" => json!({"applied": false}),
            "client/registerCapability"
            | "client/unregisterCapability"
            | "window/workDoneProgress/create"
            | "window/showMessageRequest" => Value::Null,
            method if method.ends_with("/refresh") => {
                if method == "workspace/diagnostic/refresh" {
                    step.signal = Some(ServerSignal::RefreshDiagnostics);
                }
                Value::Null
            }
            _ => {
                let error = refusal(id, METHOD_NOT_FOUND, "Not supported by redoor");
                step.to_server = Some(error.into());
                return step;
            }
        };
        step.to_server = Some(response(id, result).into());
        step
    }

    /// Logs the server's messages to people, follows its work and forwards every other
    /// notification.
    fn notified(&mut self, method: &str, params: Option<&RawValue>, message: &Bytes) -> ServerStep {
        /// Parameters of `window/logMessage` and `window/showMessage`.
        #[derive(Deserialize)]
        struct MessageParams {
            #[serde(rename = "type")]
            kind: i64,
            message: String,
        }
        let mut step = ServerStep::default();
        // The window gets the resulting activity instead of every single report.
        if matches!(method, "$/progress" | "experimental/serverStatus") {
            let problem = params.and_then(|params| {
                if method == "$/progress" {
                    self.activity.progress(params);
                    return None;
                }
                self.activity.server_status(params)
            });
            step.signal = Some(ServerSignal::ActivityChanged { problem });
            return step;
        }
        if method == "textDocument/publishDiagnostics"
            && let Some(DocumentIdentifier { uri, version }) =
                params.and_then(|params| serde_json::from_str(params.get()).ok())
        {
            // Servers report whole projects, which would only cost bandwidth.
            let Some(path) = file_path(&uri).filter(|path| self.is_open(path)) else {
                return step;
            };
            step.report = Some(DiagnosticsReport {
                path,
                version,
                pulled: false,
            });
        }
        let log = method == "window/logMessage";
        if log || method == "window/showMessage" {
            let params =
                params.and_then(|params| serde_json::from_str::<MessageParams>(params.get()).ok());
            step.signal = params.map(|MessageParams { kind, message }| {
                // tsc logs dozens of multi-line reports per keystroke, one of which quotes
                // the user's settings. Their first line tells what happened, and dropping
                // the rest keeps settings out of the log and the log useful.
                let text = if log && kind > LOG_TYPE_WARNING {
                    message
                        .lines()
                        .find(|line| !line.trim().is_empty())
                        .unwrap_or_default()
                        .to_string()
                } else {
                    message
                };
                ServerSignal::Log(text)
            });
        }
        // The log is read from the agent, so sending it to the window too would only cost
        // bandwidth.
        if !log {
            step.to_window = Some(to_line(message));
        }
        step
    }

    /// Answers `workspace/configuration`, one value per requested item.
    fn configuration(&self, params: Option<&RawValue>) -> Value {
        /// The requested settings sections.
        #[derive(Deserialize)]
        struct ConfigurationParams {
            items: Vec<ConfigurationItem>,
        }
        /// One requested section; without a name the whole settings are meant.
        #[derive(Deserialize)]
        struct ConfigurationItem {
            section: Option<String>,
        }
        let items = params
            .and_then(|params| serde_json::from_str::<ConfigurationParams>(params.get()).ok())
            .map(|params| params.items)
            .unwrap_or_default();
        items
            .iter()
            .map(|item| self.section(item.section.as_deref()).clone())
            .collect()
    }

    /// Whether the settings are written with one of this server's section names around them,
    /// as in an editor's settings file, rather than being the section itself.
    fn settings_are_sectioned(&self) -> bool {
        self.settings_sections
            .iter()
            .any(|section| self.settings.get(section.as_str()).is_some())
    }

    /// Settings in the form servers take as `initializationOptions`: when a server has a
    /// single settings section (such as `rust-analyzer`), unwrap it if the user wrapped their
    /// settings in that key; otherwise pass the settings object as-is.
    fn own_settings(&self) -> &Value {
        if let [single] = self.settings_sections.as_slice() {
            self.settings.get(single.as_str()).unwrap_or(&self.settings)
        } else {
            &self.settings
        }
    }

    /// Looks up a section such as `rust-analyzer` or `rust-analyzer.check`.
    fn section(&self, section: Option<&str>) -> &Value {
        let Some(section) = section.filter(|section| !section.is_empty()) else {
            return &self.settings;
        };
        if let Some(value) = self.settings.get(section) {
            return value;
        }
        let mut parts = section.split('.').peekable();
        if !self.settings_sections.is_empty() && !self.settings_are_sectioned() {
            // The settings are the server's own section, so its name is not part of them.
            // Another section, such as `editor`, then has no settings at all.
            let named = parts.next().unwrap_or_default();
            if !self.settings_sections.iter().any(|own| own == named) {
                return &Value::Null;
            }
        }
        parts
            .try_fold(&self.settings, |value, part| value.get(part))
            .unwrap_or(&Value::Null)
    }
}

/// `file:` URI of an absolute path.
pub(crate) fn file_uri(path: &Path) -> Option<String> {
    url::Url::from_file_path(path).ok().map(String::from)
}

/// Decoded path of a `file:` URI, `None` for any other. Servers escape characters differently,
/// so the window compares documents by path and never by URI.
pub(crate) fn file_path(uri: &str) -> Option<PathBuf> {
    let uri = url::Url::parse(uri).ok()?;
    (uri.scheme() == "file")
        .then(|| uri.to_file_path().ok())
        .flatten()
}

/// Encodes one outgoing message.
fn encode(message: &impl Serialize) -> Vec<u8> {
    // Encoding into memory fails only for types JSON cannot hold, and none is sent here.
    serde_json::to_vec(message).expect("JSON-RPC messages are always encodable")
}

/// Encodes a notification.
pub(crate) fn notification(method: &str, params: Option<&Value>) -> Bytes {
    call(None, method, params).into()
}

/// Encodes a request, or a notification when it has no `id`.
fn call(id: Option<u64>, method: &str, params: Option<impl Serialize>) -> Vec<u8> {
    encode(&Call {
        jsonrpc: JSONRPC_VERSION,
        id,
        method,
        params,
    })
}

/// `textDocument/publishDiagnostics` for the window, from an answered question.
pub(crate) fn publish_diagnostics(query: &DiagnosticsQuery, items: &RawValue) -> Bytes {
    let params = PublishDiagnosticsParams {
        uri: &query.uri,
        version: query.version,
        pulled: true,
        diagnostics: items,
    };
    to_line(&call(None, "textDocument/publishDiagnostics", Some(params)))
}

/// Cancels the request the server knows as `id`.
fn cancel_notification(id: u64) -> Bytes {
    notification("$/cancelRequest", Some(&json!({"id": id})))
}

/// Encodes a successful response.
fn response(id: &RawValue, result: impl Serialize) -> Vec<u8> {
    encode(&SuccessResponse {
        jsonrpc: JSONRPC_VERSION,
        id,
        result,
    })
}

/// Encodes a failed response; a server's own error is passed on as it is.
fn error_response(id: &RawValue, error: impl Serialize) -> Vec<u8> {
    encode(&ErrorResponse {
        jsonrpc: JSONRPC_VERSION,
        id,
        error,
    })
}

/// Encodes the agent's own refusal of a request.
fn refusal(id: &RawValue, code: i32, message: &str) -> Vec<u8> {
    error_response(id, Refusal { code, message })
}

/// Bounds text of the server that is kept and listed.
fn bounded(text: &str) -> String {
    truncate(text, MAX_LINE_BYTES).to_string()
}

/// Code and message of a JSON-RPC error object.
fn error_parts(error: &RawValue) -> (i32, String) {
    /// The fields every error has.
    #[derive(Deserialize)]
    struct ErrorObject {
        #[serde(default)]
        code: i32,
        #[serde(default)]
        message: String,
    }
    serde_json::from_str::<ErrorObject>(error.get())
        .map(|error| (error.code, error.message))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Encodes a message as either side would send it.
    fn message(value: Value) -> Bytes {
        value.to_string().into()
    }

    /// Decodes what the proxy produced.
    fn parse(bytes: &Bytes) -> Value {
        serde_json::from_slice(bytes).unwrap()
    }

    /// A proxy with the given settings and sections that has not started its handshake.
    fn proxy(sections: &[&str], settings: Value) -> Proxy {
        Proxy::new(
            "/project".to_string(),
            settings,
            sections.iter().map(|section| section.to_string()).collect(),
        )
    }

    /// A proxy whose server answered `initialize`.
    fn running() -> Proxy {
        let mut proxy = proxy(&["rust-analyzer"], Value::Null);
        let id = parse(&proxy.initialize())["id"].clone();
        proxy
            .server_message(&message(
                json!({"id": id, "result": {"capabilities": {"hoverProvider": true}}}),
            ))
            .unwrap();
        proxy
    }

    /// Sends a window's request and returns it as the server gets it.
    fn ask(proxy: &mut Proxy, id: Value, method: &str) -> Value {
        let step = proxy
            .window_message(&message(json!({"id": id, "method": method, "params": {}})))
            .unwrap();
        // Asking something is what keeps a server from being idle.
        assert!(step.used);
        parse(&step.to_server.unwrap())
    }

    /// Opens a document in the window.
    fn open(proxy: &mut Proxy, uri: &str) -> WindowStep {
        proxy
            .window_message(&message(json!({"method": "textDocument/didOpen",
                "params": {"textDocument": {"uri": uri, "version": 1, "text": "x"}}})))
            .unwrap()
    }

    /// Two windows use the same request ids, but each gets only its own answers.
    #[test]
    fn request_ids_survive_a_takeover() {
        let mut proxy = running();
        let first = ask(&mut proxy, json!(1), "textDocument/hover");
        let canceled = proxy.detach();
        // The server need not finish work nobody waits for.
        assert_eq!(parse(&canceled[0])["params"]["id"], first["id"]);

        let second = ask(&mut proxy, json!(1), "textDocument/hover");
        // The server must be able to tell the two apart.
        assert_ne!(first["id"], second["id"]);

        let late = proxy
            .server_message(&message(json!({"id": first["id"], "result": "old"})))
            .unwrap();
        // The first window's answer would otherwise look like the second one's.
        assert!(late.to_window.is_none());
        let answer = proxy
            .server_message(&message(json!({"id": second["id"], "result": "new"})))
            .unwrap();
        let answer = parse(&answer.to_window.unwrap());
        // The window finds its answer under the id it chose.
        assert_eq!(
            (&answer["id"], &answer["result"]),
            (&json!(1), &json!("new"))
        );
    }

    /// A cancel names the id the server knows, for string ids too, and only live requests.
    #[test]
    fn cancel_is_rewritten() {
        let mut proxy = running();
        let request = ask(&mut proxy, json!("a"), "textDocument/hover");
        let cancel = message(json!({"method": "$/cancelRequest", "params": {"id": "a"}}));
        let step = proxy.window_message(&cancel).unwrap();
        assert_eq!(
            parse(&step.to_server.unwrap())["params"]["id"],
            request["id"]
        );
        // Canceling happens on its own while typing stops, so it is not use.
        assert!(!step.used);
        proxy
            .server_message(&message(
                json!({"id": request["id"], "error": {"code": -32800, "message": "canceled"}}),
            ))
            .unwrap();
        // Once answered there is nothing to cancel, and the raw id could hit another request.
        assert!(proxy.window_message(&cancel).unwrap().to_server.is_none());
    }

    /// Documents are closed on detach wherever they are, dependencies outside the root too.
    #[test]
    fn detach_closes_documents_inside_and_outside_the_root() {
        let mut proxy = running();
        let inside = "file:///project/src/main.rs";
        let outside = "file:///home/me/.cargo/registry/src/x/dep-1.0.0/src/lib.rs";
        for uri in [inside, outside, "file:///project/closed.rs"] {
            let step = open(&mut proxy, uri);
            // Definitions lead into dependencies, so no document is refused by its path.
            assert_eq!(
                parse(&step.to_server.unwrap())["method"],
                "textDocument/didOpen"
            );
        }
        let hover = proxy
            .window_message(&message(json!({"id": 1, "method": "textDocument/hover",
                "params": {"textDocument": {"uri": outside}}})))
            .unwrap();
        // Requests about such a document pass as well, with their parameters intact.
        assert_eq!(
            parse(&hover.to_server.unwrap())["params"]["textDocument"]["uri"],
            outside
        );
        proxy
            .window_message(&message(json!({"method": "textDocument/didClose",
                "params": {"textDocument": {"uri": "file:///project/closed.rs"}}})))
            .unwrap();
        let closed: Vec<_> = proxy
            .detach()
            .iter()
            .map(parse)
            .filter(|message| message["method"] == "textDocument/didClose")
            .map(|message| message["params"]["textDocument"]["uri"].clone())
            .collect();
        // Exactly the still open ones: closing one twice is a protocol error.
        assert_eq!(closed, [json!(outside), json!(inside)]);
        // The next window starts without documents.
        assert!(proxy.documents().is_empty());
    }

    /// Every window sees a fresh handshake although the server had only one.
    #[test]
    fn window_handshake_is_answered_from_the_cache() {
        let mut proxy = running();
        for id in [1, 2] {
            let step = proxy
                .window_message(&message(
                    json!({"id": id, "method": "initialize", "params": {}}),
                ))
                .unwrap();
            // A second initialize would be an error for the server.
            assert!(step.to_server.is_none() && !step.used);
            assert_eq!(
                parse(&step.to_window.unwrap())["result"]["capabilities"]["hoverProvider"],
                true
            );
        }
        for method in ["initialized", "exit"] {
            let step = proxy
                .window_message(&message(json!({"method": method})))
                .unwrap();
            // A closing window must not end the server for the next one.
            assert!(step.to_server.is_none());
        }
    }

    /// A window that attaches early gets its handshake once the server is ready.
    #[test]
    fn early_initialize_is_answered_when_the_server_is_ready() {
        let mut proxy = proxy(&["rust-analyzer"], Value::Null);
        let initialize = parse(&proxy.initialize());
        let step = proxy
            .window_message(&message(
                json!({"id": 7, "method": "initialize", "params": {}}),
            ))
            .unwrap();
        // Nothing can be answered yet, and the window's request must not reach the server.
        assert!(step.to_window.is_none() && step.to_server.is_none());
        let step = proxy
            .server_message(&message(json!({"id": initialize["id"],
                "result": {"capabilities": {}, "serverInfo": {"name": "x", "version": "1.2".repeat(10_000)}}})))
            .unwrap();
        assert_eq!(parse(&step.to_window.unwrap())["id"], 7);
        // The server is told first that the handshake is over.
        assert_eq!(parse(&step.to_server.unwrap())["method"], "initialized");
        let Some(ServerSignal::Initialized { version }) = step.signal else {
            panic!("the handshake is complete");
        };
        // The version is listed on every poll, so a broken server must not bloat it.
        assert_eq!(version.map(|version| version.len()), Some(MAX_LINE_BYTES));
    }

    /// A server may offer an answer only to clients that say they can use it.
    #[test]
    fn initialize_declares_references() {
        let mut proxy = proxy(&["rust-analyzer"], Value::Null);
        let initialize = parse(&proxy.initialize());
        // Without the declaration a server may leave out `referencesProvider`.
        assert_eq!(
            initialize["params"]["capabilities"]["textDocument"]["references"],
            json!({})
        );
    }

    /// Settings answer a section whether or not they are wrapped in its name.
    #[test]
    fn configuration_supports_sectioned_and_flat_settings() {
        let inner = json!({"check": {"command": "clippy"}});
        for settings in [json!({"rust-analyzer": inner}), inner.clone()] {
            let mut proxy = proxy(&["rust-analyzer"], settings);
            // rust-analyzer wants the section's content, however it was written.
            assert_eq!(
                parse(&proxy.initialize())["params"]["initializationOptions"],
                inner
            );
            let step = proxy
                .server_message(&message(
                    json!({"id": 5, "method": "workspace/configuration",
                    "params": {"items": [{"section": "rust-analyzer"},
                        {"section": "rust-analyzer.check"},
                        {"section": "rust-analyzer.missing"}, {"section": "editor"}]}}),
                ))
                .unwrap();
            // One answer per item in order, null for what the user did not set.
            assert_eq!(
                parse(&step.to_server.unwrap()),
                json!({"jsonrpc": "2.0", "id": 5,
                    "result": [inner, {"command": "clippy"}, null, null]})
            );
        }
        let typescript = proxy(
            &["js/ts", "typescript", "javascript"],
            json!({"typescript": {"a": 1}}),
        );
        // Only the sections written down are answered once any is named.
        assert_eq!(typescript.section(Some("typescript")), &json!({"a": 1}));
        assert_eq!(typescript.section(Some("js/ts")), &Value::Null);

        // Without configured sections, dotted lookup traverses the settings object directly.
        let generic = proxy(&[], json!({"gopls": {"staticcheck": true}}));
        assert_eq!(generic.section(Some("gopls.staticcheck")), &json!(true));
    }

    /// The server's own requests never need a window.
    #[test]
    fn server_requests_are_answered_by_the_agent() {
        let mut proxy = running();
        let mut answer = |method: &str| {
            let step = proxy
                .server_message(&message(
                    json!({"id": "s1", "method": method, "params": {}}),
                ))
                .unwrap();
            // A window could not answer them, because it may not exist.
            assert!(step.to_window.is_none());
            parse(&step.to_server.unwrap())
        };
        assert_eq!(answer("client/registerCapability")["result"], Value::Null);
        assert_eq!(
            answer("workspace/semanticTokens/refresh")["result"],
            Value::Null
        );
        // Claiming an edit was applied would desynchronize the server from the files.
        assert_eq!(answer("workspace/applyEdit")["result"]["applied"], false);
        assert_eq!(
            answer("workspace/workspaceFolders")["result"][0]["uri"],
            "file:///project"
        );
        // Unknown requests need an answer too, or the server waits forever.
        assert_eq!(answer("custom/unknown")["error"]["code"], METHOD_NOT_FOUND);
    }

    /// Verbose server logs are reduced to their first line, which leaves settings out.
    #[test]
    fn verbose_logs_keep_only_their_first_line() {
        let mut proxy = running();
        let mut log = |kind: i64| {
            let text = "received options:\ntypescript: secret";
            proxy
                .server_message(&message(json!({"method": "window/logMessage",
                    "params": {"type": kind, "message": text}})))
                .unwrap()
        };
        let info = log(3);
        // tsc prints the user's settings below such a heading.
        assert!(
            matches!(info.signal, Some(ServerSignal::Log(text)) if text == "received options:")
        );
        // The window reads the log elsewhere.
        assert!(info.to_window.is_none());
        // Errors keep their explanation.
        assert!(
            matches!(log(1).signal, Some(ServerSignal::Log(text)) if text.contains("typescript"))
        );
    }

    /// Pull diagnostics are enabled when the server advertises `diagnosticProvider`.
    #[test]
    fn pull_diagnostics_follow_server_capabilities() {
        for (capabilities, expected) in [
            (
                json!({"diagnosticProvider": {"interFileDependencies": true}}),
                true,
            ),
            (json!({"diagnosticProvider": true}), true),
            (json!({"hoverProvider": true}), false),
        ] {
            let mut p = proxy(&[], Value::Null);
            let id = parse(&p.initialize())["id"].clone();
            p.server_message(&message(
                json!({"id": id, "result": {"capabilities": capabilities}}),
            ))
            .unwrap();
            assert_eq!(p.pulls_diagnostics(), expected);
        }
    }

    /// Only diagnostics the window can show are sent, however the server escapes their URI.
    #[test]
    fn diagnostics_of_unopened_files_are_dropped() {
        let mut proxy = running();
        let publish = |proxy: &mut Proxy, params: Value| {
            proxy
                .server_message(&message(
                    json!({"method": "textDocument/publishDiagnostics", "params": params}),
                ))
                .unwrap()
        };
        let uri = "file:///project/%40scope/a%20b.ts";
        open(&mut proxy, uri);
        for same in [
            uri,
            "file:///project/@scope/a%20b.ts",
            "file://localhost/project/%40scope/%61%20b.ts",
        ] {
            let params = json!({"uri": same, "version": 1, "diagnostics": [{"message": "bad"}]});
            let step = publish(&mut proxy, params.clone());
            // The window decodes the path too, so it would show these problems.
            assert_eq!(parse(&step.to_window.unwrap())["params"], params);
            // The session replaces waiting reports by this.
            assert_eq!(
                step.report,
                Some(DiagnosticsReport {
                    path: "/project/@scope/a b.ts".into(),
                    version: Some(1),
                    pulled: false,
                })
            );
        }
        for other in [
            "file:///project/other.ts",
            // The path matches, but the window has only files.
            "untitled:///project/%40scope/a%20b.ts",
        ] {
            let step = publish(&mut proxy, json!({"uri": other, "diagnostics": []}));
            // The window has nowhere to show them.
            assert!(step.to_window.is_none(), "{other}");
        }
        // What the agent cannot judge is left to the window.
        assert!(publish(&mut proxy, json!({"uri": 1})).to_window.is_some());

        proxy
            .window_message(&message(json!({"method": "textDocument/didClose",
                "params": {"textDocument": {"uri": uri}}})))
            .unwrap();
        let step = publish(&mut proxy, json!({"uri": uri, "diagnostics": []}));
        // A closed file is like one that was never opened.
        assert!(step.to_window.is_none());
    }

    /// The agent's own questions are kept apart from the window's.
    #[test]
    fn pulled_diagnostics_become_a_signal() {
        let mut proxy = running();
        let query = DiagnosticsQuery {
            uri: "file:///project/a.ts".into(),
            version: 3,
        };
        let request = parse(&proxy.diagnostics(query.clone()));
        let step = proxy
            .server_message(&message(json!({"id": request["id"],
                "result": {"kind": "full", "items": [{"message": "bad"}]}})))
            .unwrap();
        // The window did not ask, so it must not get a response.
        assert!(step.to_window.is_none());
        let Some(ServerSignal::Diagnostics { items, retry, .. }) = step.signal else {
            panic!("a diagnostics answer is a signal");
        };
        assert!(!retry);
        let published = parse(&publish_diagnostics(&query, &items.unwrap()));
        // The version lets the editor drop diagnostics of an older text.
        assert_eq!(
            published["params"],
            json!({"uri": query.uri, "version": 3, "pulled": true, "diagnostics": [{"message": "bad"}]})
        );
    }
}
