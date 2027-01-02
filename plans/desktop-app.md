# Desktop app

A Tauri 2 shell for macOS (Apple Silicon) and Linux (x86_64, arm64) that runs the ordinary
`redoor` binary as a sidecar and shows its web UI in the system webview.

## Principles

- No login screen and no user accounts. Everything belongs to one built-in user, `local`.
- Authentication stays on. Other processes and OS users can reach a loopback port, and the server
  gives shell access.
- The device of this computer always exists and always starts by itself.
- Quit closes everything: terminals, language servers, agents and the server.
- Data is separate from an installed server: app name `redoor-desktop`.
- The user can combine the two with environment variables. `REDOOR_APP_NAME=redoor` uses the
  config and data directories of the installed server, and `REDOOR_DESKTOP_USER=<name>` uses that
  user's workspace instead of `local`, because devices, tokens and keys are stored per user. Only one
  server can use a directory at a time, so the app shows a clear error while the other one runs.
- REST, UI and agents are shared with the server product. Desktop differences are few and explicit.

## Server: `redoor server --desktop`

A hidden flag on `redoor server`. Used as `redoor --app-name redoor-desktop server --desktop`.

- Reads and writes no `config.toml`. Never creates the starter `redoor`/`changeme` login. Password
  login, password change and OIDC are off in the server, not only hidden. `--config`, `--bind` and
  `--daemon` conflict with `--desktop`.
- Always binds `127.0.0.1`, without TLS. The port is `--port`/`REDOOR_PORT` when given. Otherwise it
  is the one in `<data_dir>/desktop-port`, a free one chosen and saved on first start. When the saved
  port is taken, it uses another free port for this run only and logs a warning.
- URLs always use `http://127.0.0.1:<port>`. `localhost` can resolve to `::1`, where another process
  could listen.

### Control channel

The shell owns the server's stdin and stdout, which no other process can use, so no shared secret is
needed. Messages are one JSON object per line. In desktop mode stdout carries nothing else; logs go
to the log file and stderr.

Shell to server (stdin):

- `{"type":"login","redirect":"/path?query#hash","fresh":false}`: asks for a one-time sign-in URL.
  `redirect` and `fresh` are optional.
- `{"type":"shutdown"}`: full shutdown.
- End of input means the shell is gone and is the same as `shutdown`.

Server to shell (stdout):

- `{"type":"ready","url":"http://127.0.0.1:41234"}`: once, when the server accepts connections.
- `{"type":"login","url":"http://127.0.0.1:41234/api/v1/desktop/login?token=..."}`: the answer to
  `login`, in request order.

Unknown or malformed messages are logged and ignored.

### Sign-in

`GET /api/v1/desktop/login?token=...` is public and exists only in desktop mode. A token works once,
for 60 seconds, and carries its redirect server-side. Success sets the normal session cookie and
answers 303 to the redirect (default `/`). Redirects must be same-origin paths: start with one `/`,
not `//` or `/\`, and not point to `/login`. A refused redirect is logged and replaced by `/`, so
every `login` request still gets its answer. A bad token answers 401.

A webview that is still signed in keeps its session, and the response then has no cookie, unless the
link is a fresh one. Opening another window therefore neither ends the first window's session nor
locks its vault.

Sessions use a new `SessionMethod::Desktop` for the desktop user (`local` or `REDOOR_DESKTOP_USER`), with the longest session length.
They are bound to the server process, so sessions of earlier runs stop working.
`authenticated_at` is set only when `fresh` is true, so creating access tokens still needs the
confirmation described under "Shell".

### This computer's device

In desktop mode the server makes sure at every start that the desktop user has a local device,
registers it, and starts it through the watchdog. It is the first `Local` entry of the user's
`agents.json`, created with the name `local` only when there is none. Deleting or stopping it answers
409; restarting works, and editing it starts it again. Agent responses carry
`built_in: bool`. SSH devices still start only when the user asks.

### Shutdown and restart

- Shutdown (command, end of input, SIGTERM, SIGINT): stop accepting requests, stop every running
  managed device's daemon with its shells (local and SSH) at the same time, each within a limit of
  10 seconds, then exit 0. SSH devices that cannot be reached end at the orphan limit.
  A local daemon that does not stop in time is killed, and so is whatever its terminals still
  run a second after the hangup.
- The orphan limit of local daemons in desktop mode is 60 seconds, for when the server dies. SSH
  devices keep 24 hours, because a sleeping computer also looks like a missing server.
- The restart route does not re-exec in desktop mode. The server detaches from its daemons and exits
  with code 75, and the shell starts it again. Terminals survive.
- Self-upgrade answers 409 in desktop mode; the app is replaced as a whole.
- The server info response carries `desktop: bool`, and its `config_path` is `null`; `AuthMethod`
  gains `desktop`, and the login methods response gains `desktop: bool`.

### Sharing an installed server's data

- `REDOOR_DESKTOP_USER` follows the rules of a configured login name; names of existing accounts, such
  as OIDC emails, work too.
- Only the desktop user's devices are registered. Other users' devices, sessions and workspaces, and
  an existing `config.toml`, are neither used nor changed. Password and OIDC sessions are refused but
  not deleted, so they still work when the installed server runs again.
- The server PID file lock allows one server per directory. The one that starts second exits with
  code 1 and a message on stderr, without a `ready` line.

## UI

With `desktop: true` or the `desktop` auth method:

- No user name, account menu, log out, change password or browser session list.
- "Restart server" stays. The update control links to the GitHub release page instead of upgrading.
- The built-in device has no Stop and no Delete. `/` opens it directly once, at app start.
- Passkeys are not offered in the vault, because the webview cannot use them on a loopback address.
  Passphrase unlock works.
- Instructions for connecting standalone agents from other machines are hidden, since the server
  listens on loopback only.
- `/login` opened in an ordinary browser says to use the Redoor desktop app.
- Where a fresh sign-in is needed, the UI navigates to `/login?fresh=true&redirect=...`; the shell
  handles it.
- `window.__redoorQuitBlockers()` returns `{ unsavedFiles, transfers, terminals }` as counts.

## Shell: `desktop/`

- `desktop/src-tauri` is a Cargo workspace of its own, so Linux builds of the main workspace need no
  WebKit packages. Identifier `fi.esamatti.redoor`, product name `Redoor`.
- The version comes from the root `Cargo.toml` at build time, so a release bumps one file.
- The sidecar is `redoor-sidecar`, a renamed release `redoor` binary.
- Starts the sidecar, waits for `ready`, asks for a login URL and opens the window on it. A failed
  start shows a page with the error, the log path and Retry.
- Exit code 75 restarts the sidecar. Another unexpected exit restarts it a limited number of times
  (3 within a minute), then shows the error page. A start that fails before the first `ready` shows
  it at once, with what the server wrote to stderr.
- Navigation: the app's own origin stays in the webview. `/login` is never shown: the shell asks for
  a new login URL with its `redirect` and navigates there. With `fresh=true` it first asks in a
  native dialog. Other `http(s)`/`mailto` links open in the system browser; anything else is denied.
- Links that open a new window on the own origin open another app window.
- More than 4 sign-ins of one window within a minute show the error page instead of looping.
- Downloads go to the Downloads directory under a free name.
- The webview has no Tauri IPC permissions. Tauri's own file drop handler is off so the page gets
  drops.
- Menu: app, File (New window, Close), Edit, View (Reload, Back, Forward, zoom), Window. Default
  shortcuts of the web UI keep working. On Linux the menu takes keys before the page, so it uses only
  Ctrl+Shift shortcuts and zoom; plain Ctrl keys belong to the terminal and editor.
- macOS: closing the last window hides it; the Dock icon brings it back; Quit ends the app. Linux:
  closing the last window quits.
- Quit asks for confirmation once when `__redoorQuitBlockers()` or the shell's own downloads report
  something. Then it unloads the pages so they can store drafts, sends `shutdown`, waits up to 15
  seconds and kills what is left.
- SIGTERM, SIGINT and SIGHUP quit without the question. So do Quit in the macOS Dock menu and logging
  out, which Tauri cannot intercept; they stop the server too, but do not unload the pages.
- One instance at a time; a second start focuses the first.
- In an AppImage, variables pointing into the mounted image are removed from the sidecar's
  environment so they do not leak into terminals.

## Packages and CI

- macOS: `.dmg` for Apple Silicon. Signed and notarized when the Apple secrets exist, ad-hoc signed
  otherwise. Linux: `.deb`, `.rpm` and `.AppImage` for x86_64 and arm64.
- `scripts/build-desktop.mts` builds them locally and in CI from a given or freshly built `redoor`.
- `build.yml` gets a `desktop` job that reuses the binaries of the `build` job, runs the e2e tests
  and uploads the packages. The release job publishes them with the other files.

## Tests

- Rust unit and `tests/desktop.test.ts` integration tests for the server mode.
- Playwright for the desktop differences of the UI.
- `desktop/e2e`: on Linux, WebDriver (`tauri-driver`) drives the built app: no login screen, the
  local device connects, a terminal runs a command, a download arrives, Quit leaves no process.
  macOS has no WebDriver for WKWebView, so there the packaged app is started and checked through its
  server log and process list.

## Not in the first version

Automatic updates, Intel Macs, Windows, importing devices from an installed server, a tray icon.
