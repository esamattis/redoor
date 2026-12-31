# Configuration (`config.toml`)

Server, agent, and relays share one TOML file. The same file can hold `[server]`, `[agent]`, and `[[relays]]`. Managed server devices are configured in the UI and stored per user under `<data_dir>/users/<user>/agents.json`.

The UI and remote CLI call the machines you access **devices**. A **Redoor agent**
is the process running on a device. Configuration keys, environment variables,
and process commands retain `agent` terminology.

## Location

When `--config` is omitted, Redoor loads (and may create) a conventional path:

| Privileges | Path                           |
| ---------- | ------------------------------ |
| Non-root   | `~/.config/redoor/config.toml` |
| Root       | `/etc/redoor/config.toml`      |

The `redoor` segment follows `--app-name` / `REDOOR_APP_NAME` (default `redoor`).

Pass an explicit path with:

```bash
redoor server --config /path/to/config.toml
redoor agent --config /path/to/config.toml
redoor agent relay start production --config /path/to/config.toml
```

## Precedence

For values that exist in more than one place:

**CLI flag > environment variable > `config.toml` > built-in default**

Unknown keys anywhere in the file (top level, `[server]`, `[agent]`, `[[relays]]`, and ignored legacy `[[agents]]` rows) are rejected so typos fail fast.

## Top-level

| Key           | Type   | Required | Description                                                                                    |
| ------------- | ------ | -------- | ---------------------------------------------------------------------------------------------- |
| `agent_token` | string | for `[agent]` / `[[relays]]` | Per-user agent registration secret used by standalone agents and relays (shown on the Server page in the UI). Not needed for `[server]`-only configs. When an agent opens its websocket (`/api/v1/agent/ws`), the agent and the server each prove they know it with an HMAC over fresh nonces; the token itself is never sent, and an agent refuses a server that cannot prove it. |

```toml
agent_token = "long-private-secret"
```

CLI/env overrides for the agent process: `--token` / `REDOOR_AGENT_TOKEN`.

## `[server]`

Required when running `redoor server`. Optional in agent-only configs.

| Key             | Type          | Default            | Description                                                                                                                                                                   |
| --------------- | ------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`          | integer (u16) | `7666`             | HTTP listen port. Override with `--port` / `REDOOR_PORT`.                                                                                                                     |
| `bind`          | string        | `127.0.0.1`        | Listen address. Use `0.0.0.0` only when intentionally exposing beyond localhost. Override with `--bind`.                                                                      |
| `log`           | string        | platform default\* | Server log file path. Override with `--log` / `REDOOR_SERVER_LOG`.                                                                                                            |
| `log_max_size`  | integer or string | `"10MB"`       | Size limit of the log file: bytes, or a size with `KB`, `MB` or `GB` (binary multiples), such as `"10MB"`. See [Log rotation](#log-rotation). |
| `log_level`     | string        | `info`             | Initial threshold: `trace`, `debug`, `info`, `warning`, or `error`. Override with `--log-level` or `REDOOR_SERVER_LOG_LEVEL`. Runtime UI/API changes last only until restart. |
| `log_format`    | string        | `line`             | Process stdout/file format: `line` or newline-delimited `json`. Override with `--log-format` or `REDOOR_SERVER_LOG_FORMAT`. Browser streams are always structured.            |
| `username`      | string        | see auth below     | Shorthand for one `[[server.users]]` entry: its login name. Set together with `password`.                                                                                     |
| `password`      | string        | see auth below     | Shorthand for one `[[server.users]]` entry: its password, in plaintext or as an Argon2 PHC hash (`$argon2id$...`). Non-empty when set.                                       |
| `cookie_secure` | bool          | `false`            | When `true`, session cookies are marked `Secure` (use behind an HTTPS reverse proxy). Always on with [`[server.tls]`](#servertls-built-in-https).                             |

\*Default log path: `~/.local/share/redoor/server.log` (non-root) or `/var/log/redoor/server.log` (root).

### `[server.tls]` (built-in HTTPS)

Without this table the server serves plain HTTP. With it, the server serves HTTPS on the same `port` and no longer answers plain HTTP. Use either a self-signed certificate or your own files:

| Key           | Type   | Default | Description                                                                                                                              |
| ------------- | ------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `self_signed` | bool   | `false` | Create a self-signed certificate on the first start and reuse it afterwards. Cannot be combined with `cert`/`key`.                     |
| `cert`        | string | none    | PEM certificate chain, leaf first (for example Let's Encrypt `fullchain.pem`). Set together with `key`.                                 |
| `key`         | string | none    | PEM private key of the certificate. Set together with `cert`.                                                                            |

```toml
[server.tls]
self_signed = true

# or your own certificate, read on every start (restart after renewing it):
# cert = "/etc/redoor/fullchain.pem"
# key = "/etc/redoor/privkey.pem"
```

The self-signed certificate and its key are stored in `~/.local/share/redoor/tls/` (`self-signed-cert.pem`, `self-signed-key.pem`). It is valid for `localhost`, `127.0.0.1`, `::1`, the hostname, a specific `bind` address and the primary LAN address, for 825 days, and is replaced automatically when it expires within 30 days or a file is missing. Delete both files and restart to create a new one, for example after changing the hostname. The server log shows its SHA-256 fingerprint, so you can check it against the one your browser shows before accepting the warning.

Browsers warn about a self-signed certificate until you accept it. The [remote CLI](remote-cli.md#servers-with-a-self-signed-certificate) logs in with `redoor remote login --insecure-tls`. Standalone agents must be told to skip verification with `insecure_tls = true` in `[agent]` (or `--insecure-tls`); the agent config shown on the UI home page already includes it. The agent still checks the server's [identity key](#agent-trust), but that does not replace verified TLS. Server-managed local and SSH agents need nothing: they connect through `localhost` and the SSH tunnel and skip verification automatically, as no certificate can match `localhost` through a tunnel.

Session cookies are always marked `Secure` with built-in HTTPS.

### Browser authentication

Each signed-in user owns an isolated **workspace** keyed by their canonical username (so password and OIDC logins for the same username share one workspace). Managed devices, per-user agent tokens, agent approvals, vaults, SSH keys, access tokens, terminal sessions, transfers, UI state, and editor buffers are all isolated per user. Server-wide operations (server logs, restart, upgrade, and local agents) remain equally available to all signed-in users because anyone who can run a local agent already acts as the server's OS user. Log lines written for a request name who made it (`[user=alice (password)]`), and the application menu shows who is signed in.

At least one login method must be configured, or the server refuses to start:

- **`[[server.users]]`** — a name and password per person.
- **`[server.oidc]`** — an OpenID Connect provider (see below).

```toml
[[server.users]]
name = "alice"
password = "$argon2id$v=19$m=19456,t=2,p=1$..."   # plaintext or an Argon2 PHC string

[[server.users]]
name = "bob"
password = "long-private-password"
```

Names may contain only ASCII letters, numbers, `.`, `_` and `-`, and must be unique. Every entry needs a non-empty `password`.

The server reads the logins from the config file again whenever the file changes, so adding, removing or editing a user applies on the next request without a restart. If the edited file does not parse, the server keeps the last logins that did and logs the error, and **Change password** refuses until the file is fixed; the rest of the config still needs a restart.

`[server] username` and `password` are shorthand for a single `[[server.users]]` entry. Both must be set together, and the shorthand cannot be combined with `[[server.users]]`.

`password` may be an Argon2 PHC string instead of plaintext, so the file does not hold a recoverable password. A value starting with `$argon2` is read as a hash and must parse as one, otherwise the server refuses to start. A name that is not a login is checked against a dummy hash with the default Argon2 parameters, so the response time does not tell which names exist; a hand-written hash with other cost parameters takes a different time and so still reveals its name. Hashes written by the password change form always use the default parameters.

**Breaking change:** PAM login (`[server.pam]`) was removed, because the published Linux binaries are statically linked and could never load PAM. A config that still has a `[server.pam]` section fails at startup as an unknown key; remove it and use a `[[server.users]]` entry or `[server.oidc]`.

#### Changing a password

For a `[[server.users]]` (or shorthand) login, the server home page and the application menu have a **Change password** button. It asks for the current password and a new one of at least 8 characters, writes the new password into that user's entry as an Argon2id hash (keeping the rest of the file and its comments), and takes effect at once without a restart. That user's other browsers are signed out; other users, access tokens and OIDC sessions keep working. OIDC sessions get no button: that password belongs to the provider.

#### When sessions end

The login page asks how long to stay signed in: **1 hour** (the default), **24 hours**, **1 week**, **1 month** or **1 year**. The session ends after that long without activity: using the page (clicking, typing, scrolling with the wheel or touch) and uploads or downloads that finish start the time again, while a page merely left open does not. The server enforces the length; the browser keeps the session cookie for a year whichever length you pick, restarted by activity, and a cookie of an ended session is simply refused. About a minute before the end the page warns that you will be signed out; any interaction keeps you signed in. Open terminals and live logs close when the session ends, and the page returns to the login form. For OIDC sign-ins the choice is capped by `session_lifetime_days`.

Upgrading to the release that added the choice signs everyone out once.

Sessions also end early when:

| Method   | Session ends when                                                         |
| -------- | ------------------------------------------------------------------------- |
| Password | that user's password changes or the user is removed from the config       |
| OIDC     | the issuer, client id or allowed groups change, or `[server.oidc]` is removed |

Changing a password by hand, including replacing a plaintext password with a hash of the same password, signs out that user's sessions at once, without a restart.

Do not put `agent_token` under `[server]`; it must stay at the top level.

```toml
[server]
port = 7666
bind = "127.0.0.1"
cookie_secure = false
# log = "log/server.log"
# log_level = "info"
# log_format = "line"
username = "admin"
password = "long-private-password"
```

### `[server.oidc]` (optional OpenID Connect sign-in)

Adds "Sign in with …" to the login page using any OpenID Connect provider (Pocket ID, Authentik, Keycloak, …). It is off unless this table exists. When configured, the login page leads with the provider button; password logins stay available next to it, so a provider outage cannot lock you out when one is configured. A successful sign-in creates a browser session for that user's isolated workspace, keyed by the ID token's `preferred_username` (else `email` when `email_verified` is `true`, else `sub`). Agent connections, access tokens and MCP remain scoped to each user's workspace.

| Key                     | Type             | Default                          | Description                                                                                                                         |
| ----------------------- | ---------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `issuer`                | string           | required                         | Provider issuer URL. `https://` (plain `http://` only for localhost). Its `/.well-known/openid-configuration` is used for discovery. |
| `client_id`             | string           | required                         | Client ID registered at the provider.                                                                                               |
| `client_secret`         | string           | required                         | Client secret (confidential client).                                                                                                |
| `redirect_url`          | string           | required                         | Public callback URL registered at the provider, ending in `/api/v1/auth/oidc/callback`, e.g. `https://redoor.example.com/api/v1/auth/oidc/callback`. |
| `allowed_groups`        | array of strings | unset (any account)              | The ID token's `groups` claim must contain at least one of these. Checked by Redoor even if the provider also restricts the client. When unset, every account that signs in at the provider gets in, so restrict the client at the provider instead. An empty list is an error. |
| `scopes`                | array of strings | `["openid", "profile", "groups"]` | Requested scopes. `openid` is always added. Change this if your provider releases the `groups` claim under another scope.           |
| `provider_name`         | string           | `single sign-on`                 | Button label: "Sign in with {provider_name}".                                                                                       |
| `session_lifetime_days` | integer          | `30`                             | Upper bound on the session length of OIDC sign-ins (1–400). A longer choice on the login page, such as "1 year", is cut to this.     |

The provider must support the authorization code flow with PKCE (S256), and its discovered authorization and token endpoints must follow the same `https://` rule as `issuer`. The server uses `client_secret_basic` at the token endpoint unless discovery says only `client_secret_post` is supported. Changing `issuer`, `client_id` or `allowed_groups` (including adding or removing it), or removing the table, signs out all OIDC sessions; password sessions are unaffected. Set `cookie_secure = true` when serving over HTTPS through a reverse proxy; built-in [`[server.tls]`](#servertls-built-in-https) does it automatically.

Creating an access token (in the web UI, or approving `redoor remote login`) needs a sign-in from the last minute. With OIDC, Redoor then asks the provider to check the credentials again (`prompt=login`, `max_age=0`) and only accepts the sign-in for token creation when the ID token's `auth_time` shows an authentication after the sign-in started. A provider that ignores `prompt=login` or sends no `auth_time` still signs users in, but its sessions cannot create tokens; the server log then has a warning.

```toml
[server.oidc]
issuer = "https://id.example.com"
client_id = "redoor"
client_secret = "client-secret-from-the-provider"
redirect_url = "https://redoor.example.com/api/v1/auth/oidc/callback"
allowed_groups = ["admins"]
# provider_name = "Pocket ID"
# session_lifetime_days = 30
```

## `[agent]`

Used by a standalone `redoor agent` process (and by systemd/launchd agent units). Not used for server-managed devices.

| Key          | Type   | Default                     | Description                                                                                                                                  |
| ------------ | ------ | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `server`     | string | none (required to connect)  | Redoor server URL (`http(s)://` or `ws(s)://`). Path is optional and forced to the agent endpoint `/api/v1/agent/ws`. Override with positional `SERVER` / `REDOOR_AGENT_WS`. |
| `insecure_tls` | bool | `false`                     | Skip TLS certificate verification, for a server with a [self-signed certificate](#servertls-built-in-https). Anyone able to intercept the connection could then impersonate the server. Also `--insecure-tls` / `REDOOR_AGENT_INSECURE_TLS`. |
| `server_fingerprint` | string | none (trust the first server) | Fingerprint the server's identity key must have (`SHA256:...`), shown on the UI home page and logged by the server at startup. See [Agent trust](#agent-trust). Also `--server-fingerprint` / `REDOOR_AGENT_SERVER_FINGERPRINT`. |
| `name`       | string | computer hostname           | Device name shown in the UI and remote CLI. Override with `--name` / `REDOOR_AGENT_NAME`.                                                    |
| `home`       | string | process user home directory | Home directory opened in the UI; does not limit filesystem access. Override with `--home` / `REDOOR_AGENT_HOME`.                             |
| `log`        | string | platform default\*          | Agent log file path. Override with `--log` / `REDOOR_AGENT_LOG`.                                                                             |
| `log_max_size` | integer or string | `"10MB"`         | Size limit of the log file: bytes, or a size with `KB`, `MB` or `GB` (binary multiples), such as `"10MB"`. See [Log rotation](#log-rotation). |
| `log_level`  | string | `info`                      | Initial threshold. Override with `--log-level` or `REDOOR_AGENT_LOG_LEVEL`. Runtime changes are not written to TOML.                         |
| `log_format` | string | `line`                      | Process stdout/file format: `line` or newline-delimited `json`. Override with `--log-format` or `REDOOR_AGENT_LOG_FORMAT`.                   |

\*Default log path: `~/.local/share/redoor/agent.log` (non-root) or `/var/log/redoor/agent.log` (root).

```toml
[agent]
server = "http://127.0.0.1:7666"
name = "macbook"
home = "/home/me/projects"
log = "log/agent.log"
log_level = "info"
log_format = "line"
```

CLI values take precedence over role-specific environment variables, which take precedence over TOML. Server-managed agent daemons use the defaults (and `REDOOR_AGENT_LOG_LEVEL` / `REDOOR_AGENT_LOG_FORMAT` of their own environment). Log format does not change the structured WebSocket records shown in the browser.

## Agent trust

All of a user's standalone agents and relays share one agent token, so Redoor does not rely on the token alone. The server and every agent also have an identity key of their own, created on the first start, and sign each connection's handshake with it.

### Approving agents

A standalone agent or relay that connects with a key the server does not know waits until you approve it on the Devices page. Until then it is not a device: nothing can be sent to it, and it cannot affect the device whose id it uses. The agent asks again every few seconds, so it connects right after the approval. Nothing has to be restarted.

The page shows the name, hostname and address the agent claims, and the fingerprint of its key. Only the fingerprint is proof. Compare it with the one the agent logs at startup, or print it on the device:

```bash
redoor agent fingerprint
```

- **Deny** is remembered, so the agent does not ask again. It keeps retrying rarely, and you can approve it later or remove the denial.
- **Removing** an approval disconnects the device at once. It then waits for a new approval.
- If the page warns that the device is already approved with another key, the agent was reinstalled or someone else uses the device's id. Approve the new key only if you know which. It replaces the old one.

At most 20 agents per user can wait at a time. Further ones are refused until you decide about some of them. Approvals belong to the user whose token the agent uses, and are stored in `<data_dir>/users/<user>/agent-approvals.json`. Access tokens and MCP clients can neither see nor change them.

Devices the server manages need no approval. Their agents report their key over the SSH session or local process that starts them, and the server accepts no other key for the device's id.

### Verifying the server

An agent remembers the identity key of the first server that accepts it, in `pinned-server` in its data directory, and refuses any other key from then on. To verify the first connection too, set `server_fingerprint`; the agent config shown on the UI home page includes it. When it is set, only it decides.

When the server's key changes, for example after reinstalling the server without its data directory, agents log both fingerprints and refuse the server. If the change is legitimate, correct `server_fingerprint` where it is set, and run this on each standalone device as the agent's user:

```bash
redoor agent forget-server
```

A running agent picks it up with its next attempt, within about half a minute. For an agent with its own `--app-name`, pass the same name: `redoor --app-name <name> agent forget-server`. A server cannot make an agent forget its key.

### Rotating the agent token

Rotate the token on the server home page if it may have leaked. The leaked token stops working at once for new connections. Connected devices stay connected, but every standalone agent and relay needs the new token in its configuration before it can connect again. Approvals and pinned servers stay valid, because they belong to the keys.

The server gives its managed devices the new token the next time it starts a session to them, which replaces their agent and ends its open terminals. Until then a managed agent that loses its connection cannot reconnect, for example after a server restart; start the device again in that case.

### What this does not protect against

The signatures cover only the handshake. Someone who controls the traffic between an agent and the server can let the handshake pass and then read and change everything after it, including the commands the agent runs. That is possible with:

- a compromised reverse proxy that ends the TLS connection,
- `insecure_tls = true` (or `insecure = true` in a relay), when someone on the network path intercepts the connection,
- a plain `http://` or `ws://` server URL over a network.

Use `https://` with a certificate the agent can verify. A standalone agent logs a warning when it uses `insecure_tls` or an unencrypted URL to another machine. Managed SSH devices are protected by the SSH tunnel, except those that connect directly to a `callback_url`, where the same rules apply.

Neither do the keys help once a machine itself is compromised: whoever can read an agent's data directory can pose as that agent, and the server can run commands on every device by design.

## Managed devices

Managed devices (SSH-backed or local) are added and edited in the UI (**Add device**, **Edit device**, **Remove device**) and stored per user in `<data_dir>/users/<user>/agents.json`. Agents start when you start a device from the UI or management API. The server never starts a device on its own: after a server restart, a local device whose agent is still running reconnects by itself, and an SSH device stays stopped until you start it. `[[agents]]` entries left in `config.toml` by releases older than v2.19.0 are ignored and can be removed. To keep the devices and data of such a server, first start v2.21.0 and confirm the migration in its UI.

### Device ids and names

Every device has a stable **id** (`dev_` followed by 20 lowercase letters and digits) and an editable **name**. Access token scopes and everything else the server stores refer to the id, so renaming a device never changes what a token can reach. Requests (REST, MCP, `redoor remote`) accept either the name or the id; use the id in scripts that must stay on one device across renames.

- The server assigns a fresh `id` when a device is added through the UI or API. Do not duplicate ids across entries.
- Names must be unique within a user's workspace, must not be empty, must not contain `:` or `/`, and must not look like an id.
- A standalone `redoor agent` stores its id in `agent-id` in its data directory (`~/.local/share/redoor/agent-id` by default). Its identity key is next to it in `agent-identity-key`. Copying the data directory copies both, so the clone counts as the same, already approved device and the two compete for the connection. On the cloned machine, delete both files and restart the agent; it then gets its own identity and asks for [approval](#agent-trust). Deleting only `agent-id` also makes it a separate device, but it keeps sharing the key, so whoever controls one machine could pose as the other.

### SSH-backed agent

Default when `local` is omitted or `false`. The server SSHes to the host, ensures a matching binary, and keeps the device's agent daemon running behind a Unix socket reverse forward (see [Managed agent daemons](#managed-agent-daemons)). The device's sshd must allow stream-local forwarding (`AllowStreamLocalForwarding`, `DisableForwarding`).

| Key           | Type          | Required | Description                                                                                                                                                      |
| ------------- | ------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`      | string        | yes      | SSH destination (`host` or `user@host`).                                                                                                                         |
| `id`          | string        | no       | Stable device id. Written by the server; see [Device ids and names](#device-ids-and-names).                                                                      |
| `local`       | bool          | no       | Must be absent or `false`.                                                                                                                                       |
| `username`    | string        | no       | SSH login via `ssh -l`. When omitted, OpenSSH config or `user@host` supplies it.                                                                                 |
| `ssh_port`    | integer (u16) | no       | SSH port. When omitted, OpenSSH host config / default applies (not forced to 22).                                                                                |
| `name`        | string        | no       | Device name. Defaults to the host portion of `target`.                                                                                                           |
| `install_dir` | string        | no       | Directory on the device under which the server installs the redoor binary, as `<install_dir>/<app-name>/binaries/<version>/redoor`. Defaults to `${XDG_DATA_HOME:-$HOME/.local/share}`. |
| `callback_url` | string       | no       | Optional `http(s)://` or `ws(s)://` server URL the remote daemon connects to directly instead of through an SSH reverse forward, avoiding SSH encryption overhead. Any URL path is ignored (the agent always uses `/api/v1/agent/ws`). `https://` and `wss://` connections verify the server's TLS certificate, so the remote host must trust it. |
| `password`    | string        | no       | Plaintext SSH login password. When set, the server answers OpenSSH via `SSH_ASKPASS`. Prefer keys or `ssh-agent` when possible.                                  |
| `terminal_env` | table        | no       | Extra environment variables for the device's terminals. See [Terminal environment](#terminal-environment).                                                      |

The server always installs and updates the binary itself, and the device opens the remote user's home directory. Set `install_dir` when programs cannot run from the home directory because it is mounted `noexec`, as on TrueNAS: the server then stops before uploading and says which mount refuses to run programs. `install_dir` is used literally on the device, except that a leading `~/`, `$HOME/` or `${HOME}/` is expanded to the remote user's home directory. Other shell syntax such as variables or `$(...)` is not interpreted.

### Local agent

Runs on the same machine as the server. The server reuses its own binary (`std::env::current_exe`), so nothing is installed. Like an SSH-backed agent it runs as a daemon (see [Managed agent daemons](#managed-agent-daemons)).

| Key     | Type   | Required | Description                                                                                          |
| ------- | ------ | -------- | ---------------------------------------------------------------------------------------------------- |
| `local` | bool   | yes      | Must be `true`.                                                                                      |
| `id`    | string | no       | Stable device id. Written by the server; see [Device ids and names](#device-ids-and-names).          |
| `name`  | string | no       | Device name. Defaults to the system hostname.                                                        |
| `home`  | string | no       | Home directory opened in the UI. Defaults to the spawned process user's home directory.              |
| `terminal_env` | table | no | Extra environment variables for the device's terminals. See [Terminal environment](#terminal-environment). |

SSH-only keys (`target`, `username`, `ssh_port`, `install_dir`, `callback_url`, `password`) are rejected on local entries, and `home` is rejected on SSH entries.

### Terminal environment

`terminal_env` sets extra environment variables in every terminal opened on the device, on top of what the agent itself was started with. Edit it on the device's **Edit device** page under **Terminal environment**. Saving there does not stop the agent: open terminals keep their environment and the next terminal gets the new variables.

- Names must start with a letter or `_` and contain only letters, digits and `_`. Values are used literally; `$VAR` is not expanded.
- At most 256 variables, each value at most 4096 bytes and without NUL bytes.
- They are set before the login shell reads its profile, so the profile can still change them. Many systems' `/etc/profile` resets `PATH`, so extend `PATH` in the profile instead.
- `TERM` (default `xterm-256color`) and `LANG` can be overridden here too.

Redoor also sets these in every terminal, including those of standalone agents:

| Variable        | Value                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `REDOOR_SERVER` | Hostname of the Redoor server the terminal was opened through. It cannot be set in `terminal_env`.                 |
| `LANG`          | `C.UTF-8` (`en_US.UTF-8` on macOS), only when the inherited locale is not UTF-8, for example `LANG=C` or no locale at all. Agents started over SSH or by a service manager often get no locale, and programs such as btop refuse to start without one. If `LC_ALL` or `LC_CTYPE` decides the locale, that variable is replaced instead. |

### Managed agent daemons

A managed agent (local or SSH-backed) runs as a daemon on its device, in its own namespace `<server app name>-<agent id>` (for example `redoor-dev_k3j…`). It keeps running, with its terminals, when the server restarts or an SSH connection drops; the server only rebuilds the connection. After a server restart, a local agent reconnects on its own. An SSH device waits until you start it again, and its agent, with its terminals, is still there if you do so within 24 hours.

- The daemon logs to `agent.log` in its namespace's data directory on the device, for example `~/.local/share/redoor-dev_k3j…/agent.log`. Live logs are also available in the UI.
- A daemon without a server connection for 24 hours exits on its own.
- Stop it by hand with `redoor --app-name <namespace> agent managed --stop`; `--remove` also deletes the namespace's directories.
- Every server start with a different binary replaces the daemons, which ends their terminal sessions.
- With `KillUserProcesses=yes` in the device's `logind.conf`, logging out of the device ends the daemon.
- A server installed as a systemd service before managed daemons existed must reinstall its unit (`redoor server systemd install`), which adds `KillMode=process`; otherwise restarting the service ends the local daemons. The server logs a warning while the old unit is in place.

## `[[relays]]`

Optional named SSH relays started explicitly with `redoor agent relay start ID`. Configuring an entry does not start it.

| Key              | Type          | Required | Description                                                                                 |
| ---------------- | ------------- | -------- | ------------------------------------------------------------------------------------------- |
| `id`             | string        | yes      | Unique lifecycle ID. Allowed characters: ASCII letters, numbers, `.`, `_`, `-`.             |
| `agent_id`       | string        | no       | Stable device id of the remote agent. Written by `relay start` when missing.                |
| `target`         | string        | yes      | SSH destination (`host` or `user@host`).                                                    |
| `server`         | string        | yes      | Redoor server URL reached by the relay machine (`http(s)://` or `ws(s)://`).                |
| `username`       | string        | no       | SSH login via `ssh -l`.                                                                     |
| `ssh_port`       | integer (u16) | no       | SSH port; omission preserves OpenSSH configuration.                                         |
| `name`           | string        | no       | Device name shown by the server. Defaults to the host portion of `target`.                  |
| `agent_app_name` | string        | no       | Remote agent process namespace. Defaults to `<local-app-name>-relay-<id>`.                  |
| `remote_bin`     | string        | no       | Remote Redoor binary path.                                                                  |
| `binary_source`  | string        | no       | Local Redoor binary to upload unconditionally.                                              |
| `home`           | string        | no       | Home directory published by the remote agent.                                               |
| `log`            | string        | no       | Local relay and remote-agent log. Defaults to a per-ID path.                                |
| `log_max_size`   | integer or string | no   | Size limit of `log`. Default `"10MB"`. See [Log rotation](#log-rotation).                    |
| `password`       | string        | no       | Plaintext SSH login password delivered through `SSH_ASKPASS`.                               |
| `insecure`       | bool          | no       | Disable routed TLS certificate verification. Requires a secure server URL. Default `false`. |

```toml
[[relays]]
id = "production"
target = "user@example.com"
server = "https://redoor.example.com"
name = "production-agent"
```

See [SSH relays](relays.md) for commands and runtime-file behavior.

## Log rotation

Every log file Redoor writes is kept under its `log_max_size` (default `"10MB"`): the server log, standalone agent and relay logs, and the logs of managed agent daemons (with the default limit). The size is checked when the process opens the file and again after every 100 log lines. When the file is over the limit, its older half of lines is dropped and the newer half kept, in place, so there are no rotated `.1` files to clean up.

| Section       | Limits                                               |
| ------------- | ---------------------------------------------------- |
| `[server]`    | The server log.                                      |
| `[agent]`     | The standalone agent log.                            |
| `[[relays]]`  | That relay's log.                                    |

Sizes are a plain byte count (`log_max_size = 1048576`) or a string with a `B`, `KB`, `MB` or `GB` suffix (`"512KB"`, `"10MB"`). Units are binary multiples (1 KB = 1024 bytes), and zero is rejected.

## Full shared example

```toml
# Shared by server and agent. Precedence: CLI > env > config file > default.

agent_token = "long-private-secret"

[server]
port = 7666
bind = "127.0.0.1"
cookie_secure = false
# log = "log/server.log"

[[server.users]]
name = "admin"
password = "long-private-password"

[agent]
server = "http://127.0.0.1:7666"
name = "macbook"
home = "/home/me/projects"
# server_fingerprint = "SHA256:..." # from the UI home page; see Agent trust
# log = "log/agent.log"

[[relays]]
id = "production"
target = "user@example.com"
server = "https://redoor.example.com"
name = "production-relay-agent"
```

## Related environment variables

These override matching config keys when set (CLI still wins):

| Variable                    | Affects                                                   |
| --------------------------- | --------------------------------------------------------- |
| `REDOOR_APP_NAME`           | Config/data/log namespace (default `redoor`)              |
| `REDOOR_PORT`               | `[server].port`                                           |
| `REDOOR_SERVER_LOG`         | `[server].log`                                            |
| `REDOOR_AGENT_WS`           | `[agent].server`                                          |
| `REDOOR_AGENT_TOKEN`        | top-level `agent_token` (agent process)                   |
| `REDOOR_AGENT_NAME`         | `[agent].name`                                            |
| `REDOOR_AGENT_HOME`         | `[agent].home`                                            |
| `REDOOR_AGENT_LOG`          | `[agent].log`                                             |
| `REDOOR_AGENT_INSECURE_TLS` | `[agent].insecure_tls` (`true` to skip verification)      |
| `REDOOR_AGENT_SERVER_FINGERPRINT` | `[agent].server_fingerprint`                        |
| `REDOOR_AGENT_NOTIFICATION` | desktop notification delay after connect (`off` disables) |

## MCP browser origins

MCP accepts origin-less native clients. To allow a browser-based MCP client,
list its exact HTTP(S) origin under `[server]`:

```toml
[server]
mcp_allowed_origins = ["https://trusted-client.example"]
```

See [MCP](mcp.md) for creating access tokens, client headers, and protocol limits.

Retained MCP operation output and metadata can be bounded or expired with
`REDOOR_MCP_OPERATION_JOB_QUOTA` (bytes per operation),
`REDOOR_MCP_OPERATION_GLOBAL_QUOTA` (bytes across retained operations), and
`REDOOR_MCP_OPERATION_EXPIRY_SECONDS` (terminal record lifetime). Invalid or
zero values use the documented safe defaults.
