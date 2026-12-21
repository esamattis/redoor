# MCP

Redoor exposes an authenticated, stateless MCP endpoint at `POST /mcp`. It
supports both **Streamable HTTP `2025-11-25`** (plus compatible `2025-06-18`
and `2025-03-26` clients) and **`2026-07-28`**. Every request is independent:
there is no MCP session ID, standalone GET event stream, resumable SSE, or
client capability remembered from an earlier request.

## Create an access token

MCP clients authenticate with an **access token**, the same kind of credential
the remote CLI uses. Create one under **Access tokens** in Redoor's application
menu. Choose only the permissions and devices the client needs, create the
token, and copy both the endpoint and the token from the one-time result. If
your last sign-in was more than a minute ago, Redoor asks you to sign in again
before it creates the token (see
[Access tokens need a fresh sign-in](remote-cli.md#access-tokens-need-a-fresh-sign-in)). The
result also offers a ready-made **AI agent setup prompt** containing the
endpoint and token, which you can paste to an AI agent so it configures the
server for itself.

Permissions:

| Permission | Allows |
|---|---|
| `files:read` | List, stat, read and search files |
| `files:write` | Write files, create directories, copy destinations |
| `files:delete` | Trash and delete files, move sources |
| `commands:execute` | Run commands as the agent's OS user (high trust: this bypasses every file permission) |
| `agents:manage` | Start and stop managed agents |

The device scope is either **all devices** (including devices added later) or
an explicit list of devices. Listing devices needs no permission, but only
shows devices in the token's scope.

A local managed agent runs as the same OS user as the server. Write or command
access to it can therefore change the server's own files, so leave such devices
out of the scope of tokens that should not have full control.

On a headless machine, create one with the remote CLI instead. It prints a URL
and a code; approve the token in a browser where you are signed in to Redoor
(on any device), and the command prints the token and the MCP endpoint as JSON
without saving anything. Its flags suggest the permissions and devices:

```sh
redoor remote create-token http://127.0.0.1:7666 --permissions files:read,files:write
```

Redoor stores only a SHA-256 verifier of each token, so the token cannot be
shown again; save it in the client's secret store. Editing a token changes its
permissions on the next request without a new secret. Rotation issues a new
secret for the same token and invalidates the old one at once. Deleting a
token rejects every later request that uses it. Tokens are independent of the
login password: changing the password does not invalidate them.

Tokens can only be created and managed by a browser session, and creating or
rotating one needs a sign-in from the last minute; `redoor remote login` and
`create-token` are approved in such a browser too. A token can never create or
edit tokens, so it cannot widen its own access.

Old `server mcp-token` credentials are not migrated. The files
`mcp/machine-tokens.json`, `mcp/machine-tokens.lock` and `mcp/operations/` in
the application data directory are no longer used and can be deleted.

## Client configuration

Configure an HTTP MCP client with the endpoint and bearer header:

```json
{
    "servers": {
        "redoor": {
            "url": "http://127.0.0.1:7666/mcp",
            "headers": {
                "Authorization": "Bearer YOUR_ACCESS_TOKEN"
            }
        }
    }
}
```

### Streamable HTTP (`2025-11-25`)

Standard MCP Streamable HTTP clients connect with `initialize`, send
`notifications/initialized` (which receives `202 Accepted`), and then call
`tools/list`, `tools/call`, and `ping` with `MCP-Protocol-Version: 2025-11-25`
(or `2025-06-18` / `2025-03-26`). Redoor runs statelessly: it does not issue
an `Mcp-Session-Id`, and `GET`/`DELETE` on `/mcp` return `405 Method Not
Allowed`.

### Stateless `2026-07-28`

Clients speaking MCP `2026-07-28` may call `server/discover`, `tools/list`, or
`tools/call` directly without `initialize`. Each POST must include:

- `MCP-Protocol-Version: 2026-07-28`
- `Mcp-Method` matching the JSON-RPC method
- `Mcp-Name` matching `params.name` for `tools/call`, using the specification's
  Base64 sentinel encoding when it is not safe plain ASCII
- `params._meta["io.modelcontextprotocol/protocolVersion"]`
- `params._meta["io.modelcontextprotocol/clientCapabilities"]`, which may be
  an empty object

Client identity in `_meta` is optional diagnostic information and never
changes authorization. A direct first request may be `tools/call`; discovery
is optional.

The integration tests cover both contracts, including a small `2026-07-28`
helper in `tests/mcp-client.ts`. Clients that require an `Mcp-Session-Id` or a
standalone `GET` SSE stream are not supported.

## Network and Origin security

Redoor binds to loopback by default. Keep the loopback URL for a client on the
same machine. Remote deployments must terminate HTTPS before exposing MCP;
bearer tokens must not cross an unencrypted remote network.

Origin-less native clients are accepted. Browser clients must have their exact
origin configured:

```toml
[server]
mcp_allowed_origins = ["https://trusted-client.example"]
```

An unconfigured or malformed `Origin` receives 403. MCP has its own narrow
CORS and bearer middleware and does not inherit the wildcard browser API CORS
or the rule that treats non-`/api/` paths as public.

### Command output

A foreground `run_command` waits for the command and returns everything in one
result: the outcome and the output as decoded text.

```json
{
    "operation_id": "6f1c…",
    "kind": "command",
    "state": "completed",
    "termination": { "type": "exit", "code": 1, "signal": null },
    "cancel_requested": false,
    "stdout": "building…\n[... 120345 bytes omitted ...]\nerror: missing file\n",
    "stderr": "",
    "binary": false,
    "truncated": true,
    "omitted_bytes": { "stdout": 120345, "stderr": 0 },
    "retained_bytes": { "stdout": 32768, "stderr": 0 },
    "next_offsets": { "stdout": 32768, "stderr": 0 },
    "more": false
}
```

The result's text block carries the same result as plain text, because many
clients show the model only that block:

```text
exit code 1 (operation 6f1c…)
--- stdout ---
building…
[... 120345 bytes omitted ...]
error: missing file
```

Output is retained per pipe. `output_limit` (default 64 KiB, at most the
per-job quota) is split evenly between stdout and stderr, and each pipe's share
evenly between its **head** (the first bytes) and its **tail** (the newest
bytes). When a pipe writes more, the bytes between head and tail are dropped
and counted in `omitted_bytes`; the text shows
`[... N bytes omitted ...]` where the head meets the tail, because errors are
usually at the end. Output is decoded as UTF-8; invalid bytes become U+FFFD and
set `binary: true`.

One response carries at most 64 KiB of output. If the retained output is
larger (only possible with a larger `output_limit`), the foreground result
shows each pipe's start and end with a
`[... N retained bytes not shown …]` marker, `more` is `true`, and
`next_offsets` points at the first byte not shown.

`read_command_output` pages retained output. Each pipe pages separately:
`stdout_offset` and `stderr_offset` (default 0) are positions in the retained
bytes, taken from the previous result's `next_offsets`; `stream` is `stdout`,
`stderr` or `both` (default); `limit` (4 bytes to 64 KiB, default 64 KiB) is
shared by the requested pipes, each getting at least 4 bytes. The result has the same `stdout`/`stderr`,
`binary`, `next_offsets`, `retained_bytes`, `omitted_bytes`, `truncated` and
`more` fields, plus `operation_id`, `state` and `termination`; a pipe that was
not requested is left out. A page never ends inside a UTF-8 character: the cut
backs off by up to three bytes and the next page starts there. While the
command runs, an unfinished character at the end of its output is left for a
later read. Offsets are
stable once the command finished; while it runs, the tail keeps rolling.

Background commands (`mode: "background"`) return only the operation id;
`get_operation` reports `state`, `termination`, `retained_bytes`,
`omitted_bytes` and `truncated`, and `read_command_output` pages the output.

Every other tool's text block is the JSON of its `structuredContent`.

### Input schemas

`tools/list` publishes an `inputSchema` for every tool with all accepted arguments,
their defaults, limits and possible values. A wrong type or value is rejected with
`-32602` and a message naming the argument, for example
`limit: invalid type: string "10", expected u64`. Numbers above a published limit are
lowered to it, `null` for an optional argument counts as leaving it out, and unknown
arguments are ignored (except by `hello`).

### Output schemas

`tools/list` publishes an `outputSchema` (JSON Schema 2020-12) for every tool. It
declares all fields of `structuredContent`, which of them are always present,
nullable fields and the possible values of fields such as `state`, `status` and
entry `type`. Later versions may add fields, so clients should ignore unknown ones.

Responses are bounded JSON. This initial server does not emit SSE, advertise
subscriptions/resources/prompts, or initiate calls into a client.

## Device tools and authorization

The catalog contains `hello`, `list_devices`, `get_device`, `run_command`,
`get_operation`, `read_command_output`, `cancel_operation`, `list_directory`,
`stat_path`, `read_file`, `write_file`, `copy_path`, `move_path`,
`delete_path`, `create_directory`, `search_paths`, `search_contents`,
`start_managed_agent` and `stop_managed_agent`. `tools/list` only returns the
tools the token's permissions allow, so a model never sees tools it cannot use.

| Tool | Permissions |
|---|---|
| `hello`, `list_devices`, `get_device` | none (inventory is filtered to the device scope) |
| `run_command`, `read_command_output` | `commands:execute` |
| `get_operation`, `cancel_operation` | the permissions of the operation's kind |
| `list_directory`, `stat_path`, `read_file`, `search_paths`, `search_contents` | `files:read` |
| `write_file`, `create_directory` | `files:write` |
| `copy_path` | `files:read` on the source, `files:write` on the destination |
| `move_path` | `files:read`, `files:write` and `files:delete` on the source, `files:write` on the destination |
| `delete_path` | `files:delete` |
| `start_managed_agent`, `stop_managed_agent` | `agents:manage` |

Every filesystem request includes an explicit `device_id` and absolute path.
`device_id` accepts the stable device id or the device's current name; the id
keeps pointing at the same device after a rename, a name follows whichever
device has it now. There is no remembered device or working directory. Each call checks its
permissions on the devices it touches through the same decision function the
REST API uses. Managed lifecycle calls reject external agents.

Background commands and copy/move calls return an operation UUID. Operation
state, output pages, and cancellation are restricted to the access token that
admitted the work; rotating the token keeps its id, so ownership survives
rotation. Current device and permission checks run again when work is
inspected or canceled. Cancellation acceptance is reported separately from
remote termination acknowledgement. Optional `idempotency_key` values on
transfer admission are scoped to the token and bound to the tool and its
arguments; reusing a key for a different tool or different arguments is
rejected. Concurrent retries share one durable operation UUID. If a keyed
admission's remote start fails, inspect that operation for the failure;
retrying the same key returns the original admission without starting new
work. Transfer completion is persisted independently of client polling. After
a server restart, retained operations cannot cancel work admitted by the new
server.

`read_file` and `write_file` are limited to 64 KiB per call. MCP does not
transfer big files between the client and a device; use the remote CLI
(`redoor remote cp`) for that. Copies and moves between devices have no size
limit, because the bytes stay in Redoor's backpressured device transfer
pipeline and never pass through the MCP client. Command retention is capped at
1 MiB per operation and 64 MiB globally; once the global quota is used up, a
command keeps rolling its newest bytes through the tail space it already has,
reports truncation, and keeps draining the agent stream. Retained output
expires 24 hours after the operation last changed. Configure these with
`REDOOR_MCP_OPERATION_JOB_QUOTA`, `REDOOR_MCP_OPERATION_GLOBAL_QUOTA`, and
`REDOOR_MCP_OPERATION_EXPIRY_SECONDS`. Directory and search results are
bounded.

The deployment remains single-server: live agent routes and transfer progress
are process-local. Operation admissions and retained command output are durable;
a server restart marks work lacking a terminal acknowledgement `interrupted`
and never repeats it. On startup the server also reconciles output spools with
their records (cutting bytes written after the last save, dropping output a
crash lost, and keeping only the head of interrupted commands, whose tail may
have been mid-update), deletes spools and temporary files no record owns, and recounts
the global quota from the files on disk. Records in an older format are
discarded. Multiple replicas require shared
operation storage plus routing to the server that owns each device connection.
Filesystem-root confinement is not implemented; stronger confinement must be
canonical, symlink-aware, and enforced by the agent or its OS container.
