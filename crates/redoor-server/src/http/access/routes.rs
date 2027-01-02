//! The route access table: which principal may call which REST route.
//!
//! Keeping every rule in one exhaustive table makes the token surface reviewable at a glance,
//! and any route missing from it falls back to session-only, so new routes are denied to
//! tokens until someone decides otherwise.

use axum::http::{Method, Uri};
use redoor_protocol::api::tokens::Permission::{
    self, AgentsManage, CommandsExecute, FilesDelete, FilesRead, FilesWrite,
};

/// What a route requires from the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Access {
    /// No credential: login, logout, the OIDC sign-in round trip and the agent endpoint, which
    /// checks the agent token itself.
    Public,
    /// Browser sessions only: server and agent configuration, token management, live sockets.
    SessionOnly,
    /// Any session or token; the handler filters what it returns by device scope.
    AnyPrincipal,
    /// The route has an `{agent}` parameter and needs every listed permission on that device.
    Device(&'static [Permission]),
    /// The devices are in the request body, so the handler must call `Principal::require`.
    Handler,
}

/// Classifies a matched route template. `None` means the route has no entry, which the
/// middleware treats as session-only (deny for tokens).
pub(crate) fn classify(method: &Method, matched_path: &str) -> Option<Access> {
    // Routes that also exist with a trailing `/{*path}` share the same rule.
    let path = matched_path
        .strip_suffix("/{*path}")
        .unwrap_or(matched_path);
    let access = match (method.as_str(), path) {
        ("GET", "/api/v1/agent/ws") | ("POST", "/api/v1/login" | "/api/v1/logout") => {
            Access::Public
        }
        // The sign-in round trip happens before a session exists; the callback authenticates
        // the provider's answer itself.
        (
            "GET",
            "/api/v1/auth/methods" | "/api/v1/auth/oidc/login" | "/api/v1/auth/oidc/callback",
        ) => Access::Public,
        // The one-time token in the URL is the credential; 404 outside desktop mode.
        ("GET", "/api/v1/desktop/login") => Access::Public,
        // The CLI login flow: the CLI starts a request and long-polls it before it has any
        // credential; `wait` authenticates with the request's poll secret itself.
        ("POST", "/api/v1/cli-logins" | "/api/v1/cli-logins/{id}/wait") => Access::Public,

        // Live sockets, server configuration and agent configuration.
        (
            "GET",
            "/api/v1/ui/ws"
            | "/api/v1/server/logs/ws"
            | "/api/v1/agents/{agent}/logs/ws"
            | "/api/v1/terminals/{id}/ws",
        )
        // Interactive shells: a token or MCP client must never list, open or take over one.
        | ("GET", "/api/v1/terminals")
        | ("POST", "/api/v1/agents/{agent}/terminals")
        | ("DELETE", "/api/v1/terminals/{id}")
        | ("GET", "/api/v1/protocol-mismatches" | "/api/v1/server")
        // Deciding which agents may connect, and the secret they prove: a token must never be
        // able to let in a device or lock the user's own devices out.
        | ("GET", "/api/v1/agent-approvals")
        | (
            "POST",
            "/api/v1/agent-approvals/{id}/approve"
            | "/api/v1/agent-approvals/{id}/deny"
            | "/api/v1/agent-token/rotate",
        )
        | ("DELETE", "/api/v1/agent-approvals/{id}")
        | ("GET" | "PUT", "/api/v1/server/logging-level" | "/api/v1/user/state")
        | ("GET" | "PUT" | "DELETE", "/api/v1/user/editor-buffers/{key}")
        | ("POST", "/api/v1/server/restart" | "/api/v1/server/upgrade")
        | ("POST", "/api/v1/agents" | "/api/v1/local-agents")
        | ("PUT" | "DELETE", "/api/v1/agents/{agent}" | "/api/v1/local-agents/{agent}")
        | (
            "GET",
            "/api/v1/agents/{agent}/configuration" | "/api/v1/local-agents/{agent}/configuration",
        )
        | ("GET" | "PUT", "/api/v1/agents/{agent}/logging-level")
        // Variables every new shell starts with, so as sensitive as opening the shell.
        | ("PUT", "/api/v1/agents/{agent}/terminal-env")
        | ("POST", "/api/v1/agents/{agent}/echo") => Access::SessionOnly,

        // Systemd unit management is a UI feature; tokens and MCP manage units through exec,
        // whose permission already covers running systemctl.
        (
            "GET",
            "/api/v1/agents/{agent}/systemd"
            | "/api/v1/agents/{agent}/systemd/path-status"
            | "/api/v1/agents/{agent}/systemd/system/units"
            | "/api/v1/agents/{agent}/systemd/system/units/{unit}"
            | "/api/v1/agents/{agent}/systemd/system/units/{unit}/journal"
            | "/api/v1/agents/{agent}/systemd/user/{user}/units"
            | "/api/v1/agents/{agent}/systemd/user/{user}/units/{unit}"
            | "/api/v1/agents/{agent}/systemd/user/{user}/units/{unit}/journal",
        )
        | (
            "POST",
            "/api/v1/agents/{agent}/systemd/system/units/{unit}/actions"
            | "/api/v1/agents/{agent}/systemd/system/daemon-reload"
            | "/api/v1/agents/{agent}/systemd/user/{user}/units/{unit}/actions"
            | "/api/v1/agents/{agent}/systemd/user/{user}/daemon-reload",
        )
        | ("PUT", "/api/v1/agents/{agent}/systemd/user/{user}/linger") => Access::SessionOnly,

        // Starting a language server runs project code and an attached window reads files, so a
        // token must not reach one without the permissions of exec and file access.
        (
            "GET",
            "/api/v1/agents/{agent}/language-servers"
            | "/api/v1/agents/{agent}/language-servers/{id}/logs"
            | "/api/v1/agents/{agent}/language-servers/{id}/ws",
        )
        | (
            "POST",
            "/api/v1/agents/{agent}/language-servers"
            | "/api/v1/agents/{agent}/language-servers/discover"
            | "/api/v1/agents/{agent}/language-servers/{id}/restart",
        )
        | ("DELETE", "/api/v1/agents/{agent}/language-servers/{id}") => Access::SessionOnly,

        // Changing the login password: a token must never be able to take over the account.
        ("PUT", "/api/v1/auth/password") => Access::SessionOnly,
        // Keeping a browser session alive; tokens do not idle out.
        ("POST", "/api/v1/session/activity") => Access::SessionOnly,
        // Rotating a browser session's cookie secret; tokens have no cookie to rotate.
        ("POST", "/api/v1/session/rotate") => Access::SessionOnly,
        // Listing and signing out browser sessions: a token must never end the user's browsers
        // or see where they signed in from.
        ("GET" | "DELETE", "/api/v1/sessions") | ("DELETE", "/api/v1/sessions/{id}") => {
            Access::SessionOnly
        }

        // SSH keys and host keys carry login passwords and file keys and change what the
        // server can log in to.
        ("GET", "/api/v1/agents/{agent}/ssh-host-key")
        | ("POST", "/api/v1/agents/{agent}/ssh-host-key/pin")
        | ("GET" | "POST" | "DELETE", "/api/v1/agents/{agent}/ssh-key")
        | ("POST", "/api/v1/agents/{agent}/ssh-key/rewrap")
        | ("POST" | "DELETE", "/api/v1/agents/{agent}/ssh-key/manual")
        | ("POST", "/api/v1/agents/{agent}/ssh-key/manual/confirm")
        | ("GET", "/api/v1/vault/ssh-keys") => Access::SessionOnly,

        // The vault and encrypted files: a token or MCP client may copy ciphertext through the
        // ordinary file routes, but never decrypt or change the vault.
        ("GET" | "POST" | "PATCH", "/api/v1/vault")
        | ("GET", "/api/v1/vault/unlock-material")
        | ("POST", "/api/v1/vault/slots" | "/api/v1/vault/rotate")
        | ("PATCH" | "DELETE", "/api/v1/vault/slots/{id}")
        | ("POST", "/api/v1/vault/slots/{id}/used" | "/api/v1/vault/keys/{key_id}/destroy")
        | ("GET" | "PUT", "/api/v1/vault/backup")
        | ("POST", "/api/v1/vault/devices")
        | ("GET" | "DELETE", "/api/v1/vault/devices/{id}")
        | (
            "POST",
            "/api/v1/vault/devices/{id}/open" | "/api/v1/vault/devices/{id}/touch",
        )
        | ("GET", "/api/v1/agents/{agent}/vault/header")
        | (
            "POST",
            "/api/v1/agents/{agent}/vault/read"
            | "/api/v1/agents/{agent}/vault/download"
            | "/api/v1/agents/{agent}/vault/rewrap"
            | "/api/v1/agents/{agent}/vault/reencrypt",
        )
        | ("PUT", "/api/v1/agents/{agent}/vault/edit" | "/api/v1/agents/{agent}/vault/raw") => {
            Access::SessionOnly
        }

        // Reading, approving and denying a CLI login: approving mints a token, so like token
        // management it is never grantable.
        ("GET", "/api/v1/cli-logins/{id}")
        | ("POST", "/api/v1/cli-logins/{id}/approve" | "/api/v1/cli-logins/{id}/deny") => {
            Access::SessionOnly
        }
        // Token management: never grantable, so a token cannot mint a broader one.
        ("GET" | "POST", "/api/v1/tokens")
        | ("PUT" | "DELETE", "/api/v1/tokens/{token_id}")
        | ("POST", "/api/v1/tokens/{token_id}/rotate") => Access::SessionOnly,
        // A token may read and delete itself, which is what CLI status and logout use.
        ("GET" | "DELETE", "/api/v1/tokens/current") => Access::AnyPrincipal,

        // Who is calling only describes the caller itself.
        ("GET", "/api/v1/auth/me") => Access::AnyPrincipal,

        // Inventory and transfer listings are filtered by scope in their handlers.
        ("GET", "/api/v1/agents" | "/api/v1/transfers/progress" | "/api/v1/partials") => {
            Access::AnyPrincipal
        }
        // The upload request id is an unguessable client UUID and only cancels.
        ("DELETE", "/api/v1/upload-requests/{token}") => Access::AnyPrincipal,

        ("GET", "/api/v1/agents/{agent}") => Access::Device(&[]),
        // Upgrade progress is part of managing the agent, like starting the upgrade.
        ("GET" | "DELETE", "/api/v1/agents/{agent}/upgrade") => Access::Device(&[AgentsManage]),
        (
            "POST",
            "/api/v1/agents/{agent}/start"
            | "/api/v1/agents/{agent}/shutdown"
            | "/api/v1/agents/{agent}/retry-start"
            | "/api/v1/agents/{agent}/restart"
            | "/api/v1/agents/{agent}/upgrade",
        ) => Access::Device(&[AgentsManage]),
        ("POST", "/api/v1/agents/{agent}/exec" | "/api/v1/agents/{agent}/open")
        | ("DELETE", "/api/v1/agents/{agent}/exec/{execution_id}") => {
            Access::Device(&[CommandsExecute])
        }
        (
            "GET",
            "/api/v1/agents/{agent}/ls"
            | "/api/v1/agents/{agent}/metadata"
            | "/api/v1/agents/{agent}/git/context"
            | "/api/v1/agents/{agent}/git/status"
            | "/api/v1/agents/{agent}/git/entries"
            | "/api/v1/agents/{agent}/git/file-bases"
            | "/api/v1/agents/{agent}/git/tree"
            | "/api/v1/agents/{agent}/git/blob"
            | "/api/v1/agents/{agent}/git/download"
            | "/api/v1/agents/{agent}/git/commit-diff"
            | "/api/v1/agents/{agent}/git/log"
            | "/api/v1/agents/{agent}/git/commit-neighbors"
            | "/api/v1/agents/{agent}/git/branches"
            | "/api/v1/agents/{agent}/git/tags"
            | "/api/v1/agents/{agent}/git/worktrees"
            | "/api/v1/agents/{agent}/raw"
            | "/api/v1/agents/{agent}/selection"
            | "/api/v1/agents/{agent}/accounts"
            | "/api/v1/agents/{agent}/trash",
        )
        | (
            "POST",
            "/api/v1/agents/{agent}/find"
            | "/api/v1/agents/{agent}/grep"
            | "/api/v1/agents/{agent}/directory-size"
            | "/api/v1/agents/{agent}/git/diff"
            | "/api/v1/agents/{agent}/git/worktree-status"
            | "/api/v1/agents/{agent}/one-time-token",
        ) => Access::Device(&[FilesRead]),
        (
            "PUT",
            "/api/v1/agents/{agent}/raw"
            | "/api/v1/agents/{agent}/archive"
            | "/api/v1/agents/{agent}/edit",
        )
        | (
            "POST",
            "/api/v1/agents/{agent}/mkdir"
            | "/api/v1/agents/{agent}/chmod"
            | "/api/v1/agents/{agent}/chown"
            | "/api/v1/agents/{agent}/trash/restore",
        ) => Access::Device(&[FilesWrite]),
        // Renaming removes the old name, so it needs delete as well as write.
        ("POST", "/api/v1/agents/{agent}/rename") => Access::Device(&[FilesWrite, FilesDelete]),
        ("DELETE", "/api/v1/agents/{agent}/raw" | "/api/v1/agents/{agent}/trash") => {
            Access::Device(&[FilesDelete])
        }

        // The devices are named in the body or found through a transfer id.
        (
            "POST",
            "/api/v1/copy"
            | "/api/v1/copy/preflight"
            | "/api/v1/move"
            | "/api/v1/diff"
            | "/api/v1/partials/resume"
            | "/api/v1/partials/discard"
            | "/api/v1/transfers/{transfer_id}/pause",
        )
        | ("DELETE", "/api/v1/transfers/{transfer_id}") => Access::Handler,

        _ => return None,
    };
    Some(access)
}

/// Routes whose request or response body can stream for a long time in a browser, so the
/// access layer keeps their session open until the body is done (see
/// `AuthState::hold_for_transfer`). The browser cannot report activity for a native download
/// or while the user just waits for an upload, so without this a long transfer would outlive
/// the 15 minute idle session it runs in.
pub(crate) fn is_session_transfer(method: &Method, matched_path: &str) -> bool {
    let path = matched_path
        .strip_suffix("/{*path}")
        .unwrap_or(matched_path);
    matches!(
        (method.as_str(), path),
        (
            "GET",
            "/api/v1/agents/{agent}/raw"
                | "/api/v1/agents/{agent}/git/download"
                | "/api/v1/agents/{agent}/selection"
        ) | (
            "PUT",
            "/api/v1/agents/{agent}/raw"
                | "/api/v1/agents/{agent}/archive"
                | "/api/v1/agents/{agent}/vault/raw"
        ) | ("POST", "/api/v1/agents/{agent}/vault/download")
    )
}

/// Identifies raw GETs carrying a one-time link token; their handler validates the link, so
/// they need no session or access token.
pub(crate) fn is_one_time_token_raw_request(method: &Method, uri: &Uri) -> bool {
    if method != Method::GET {
        return false;
    }
    let Some(remainder) = uri.path().strip_prefix("/api/v1/agents/") else {
        return false;
    };
    let Some((agent, raw_path)) = remainder.split_once("/raw") else {
        return false;
    };
    if agent.is_empty()
        || agent.contains('/')
        || !(raw_path.is_empty() || raw_path.starts_with('/'))
    {
        return false;
    }
    uri.query().is_some_and(|query| {
        query.split('&').any(|parameter| {
            parameter
                .split_once('=')
                .is_some_and(|(name, value)| name == "one_time_token" && !value.is_empty())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Representative rows of the table, so an accidental edit shows up as a test failure.
    #[test]
    fn table_rows() {
        let cases = [
            (Method::GET, "/api/v1/agent/ws", Access::Public),
            (Method::POST, "/api/v1/login", Access::Public),
            (Method::GET, "/api/v1/auth/oidc/callback", Access::Public),
            (Method::GET, "/api/v1/auth/methods", Access::Public),
            (Method::GET, "/api/v1/desktop/login", Access::Public),
            (Method::POST, "/api/v1/cli-logins", Access::Public),
            (Method::POST, "/api/v1/cli-logins/{id}/wait", Access::Public),
            (Method::GET, "/api/v1/cli-logins/{id}", Access::SessionOnly),
            (
                Method::POST,
                "/api/v1/cli-logins/{id}/approve",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/cli-logins/{id}/deny",
                Access::SessionOnly,
            ),
            (Method::GET, "/api/v1/agent-approvals", Access::SessionOnly),
            (
                Method::POST,
                "/api/v1/agent-approvals/{id}/approve",
                Access::SessionOnly,
            ),
            (
                Method::DELETE,
                "/api/v1/agent-approvals/{id}",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/agent-token/rotate",
                Access::SessionOnly,
            ),
            (Method::PUT, "/api/v1/auth/password", Access::SessionOnly),
            (
                Method::POST,
                "/api/v1/session/activity",
                Access::SessionOnly,
            ),
            (Method::POST, "/api/v1/session/rotate", Access::SessionOnly),
            (Method::GET, "/api/v1/sessions", Access::SessionOnly),
            (Method::DELETE, "/api/v1/sessions", Access::SessionOnly),
            (Method::DELETE, "/api/v1/sessions/{id}", Access::SessionOnly),
            (Method::GET, "/api/v1/auth/me", Access::AnyPrincipal),
            (Method::GET, "/api/v1/agents", Access::AnyPrincipal),
            (Method::POST, "/api/v1/agents", Access::SessionOnly),
            (Method::GET, "/api/v1/agents/{agent}", Access::Device(&[])),
            (Method::PUT, "/api/v1/agents/{agent}", Access::SessionOnly),
            (
                Method::PUT,
                "/api/v1/user/editor-buffers/{key}",
                Access::SessionOnly,
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/ls/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/tree/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/entries/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/file-bases/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/commit-diff",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/log/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/commit-neighbors/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/tags",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/download/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/selection/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/git/worktrees/{*path}",
                Access::Device(&[FilesRead]),
            ),
            (
                Method::PUT,
                "/api/v1/agents/{agent}/archive/{*path}",
                Access::Device(&[FilesWrite]),
            ),
            (
                Method::DELETE,
                "/api/v1/agents/{agent}/raw/{*path}",
                Access::Device(&[FilesDelete]),
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/rename",
                Access::Device(&[FilesWrite, FilesDelete]),
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/exec",
                Access::Device(&[CommandsExecute]),
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/start",
                Access::Device(&[AgentsManage]),
            ),
            (Method::GET, "/api/v1/terminals", Access::SessionOnly),
            (
                Method::POST,
                "/api/v1/agents/{agent}/terminals",
                Access::SessionOnly,
            ),
            (
                Method::DELETE,
                "/api/v1/terminals/{id}",
                Access::SessionOnly,
            ),
            (
                Method::PUT,
                "/api/v1/agents/{agent}/terminal-env",
                Access::SessionOnly,
            ),
            (
                Method::GET,
                "/api/v1/terminals/{id}/ws",
                Access::SessionOnly,
            ),
            (Method::POST, "/api/v1/server/restart", Access::SessionOnly),
            (Method::POST, "/api/v1/server/upgrade", Access::SessionOnly),
            (
                Method::POST,
                "/api/v1/agents/{agent}/ssh-key",
                Access::SessionOnly,
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/ssh-host-key",
                Access::SessionOnly,
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/ssh-key",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/ssh-key/rewrap",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/ssh-key/manual",
                Access::SessionOnly,
            ),
            (
                Method::DELETE,
                "/api/v1/agents/{agent}/ssh-key/manual",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/ssh-key/manual/confirm",
                Access::SessionOnly,
            ),
            (Method::GET, "/api/v1/vault/ssh-keys", Access::SessionOnly),
            // Device secrets keep the vault unlocked in one browser session; never a token's.
            (Method::POST, "/api/v1/vault/devices", Access::SessionOnly),
            (
                Method::POST,
                "/api/v1/vault/devices/{id}/open",
                Access::SessionOnly,
            ),
            (
                Method::DELETE,
                "/api/v1/vault/devices/{id}",
                Access::SessionOnly,
            ),
            (Method::GET, "/api/v1/tokens", Access::SessionOnly),
            (Method::GET, "/api/v1/tokens/current", Access::AnyPrincipal),
            (
                Method::POST,
                "/api/v1/tokens/{token_id}/rotate",
                Access::SessionOnly,
            ),
            // Systemd management is a browser feature; tokens use exec instead.
            (
                Method::GET,
                "/api/v1/agents/{agent}/systemd/system/units/{unit}/journal",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/systemd/user/{user}/units/{unit}/actions",
                Access::SessionOnly,
            ),
            (
                Method::PUT,
                "/api/v1/agents/{agent}/systemd/user/{user}/linger",
                Access::SessionOnly,
            ),
            // Language servers run project code and are a browser feature.
            (
                Method::POST,
                "/api/v1/agents/{agent}/language-servers/discover",
                Access::SessionOnly,
            ),
            (
                Method::POST,
                "/api/v1/agents/{agent}/language-servers",
                Access::SessionOnly,
            ),
            (
                Method::DELETE,
                "/api/v1/agents/{agent}/language-servers/{id}",
                Access::SessionOnly,
            ),
            (
                Method::GET,
                "/api/v1/agents/{agent}/language-servers/{id}/ws",
                Access::SessionOnly,
            ),
            (Method::POST, "/api/v1/copy", Access::Handler),
            (
                Method::DELETE,
                "/api/v1/transfers/{transfer_id}",
                Access::Handler,
            ),
        ];
        for (method, path, expected) in cases {
            // Each route keeps exactly the access decided in the design.
            assert_eq!(classify(&method, path), Some(expected), "{method} {path}");
        }
    }

    /// Default deny: a route nobody classified gets no rule, so it is not reachable with a token.
    #[test]
    fn unknown_routes_are_session_only() {
        // A new route without a table entry has no rule, so the middleware denies tokens.
        assert_eq!(classify(&Method::GET, "/api/v1/new-feature"), None);
        // A known path with an unlisted method is unclassified the same way.
        assert_eq!(classify(&Method::PATCH, "/api/v1/agents/{agent}/raw"), None);
    }

    /// Only streaming uploads and downloads hold their session open; ordinary requests must
    /// not, or background polling would keep an idle browser signed in.
    #[test]
    fn only_transfers_hold_the_session_open() {
        // Downloads, with and without a path, keep the session open while they stream.
        assert!(is_session_transfer(
            &Method::GET,
            "/api/v1/agents/{agent}/raw/{*path}"
        ));
        assert!(is_session_transfer(
            &Method::GET,
            "/api/v1/agents/{agent}/git/download"
        ));
        assert!(is_session_transfer(
            &Method::GET,
            "/api/v1/agents/{agent}/selection/{*path}"
        ));
        // Uploads do too, including encrypted ones.
        assert!(is_session_transfer(
            &Method::PUT,
            "/api/v1/agents/{agent}/archive/{*path}"
        ));
        assert!(is_session_transfer(
            &Method::PUT,
            "/api/v1/agents/{agent}/vault/raw/{*path}"
        ));
        // Deleting through the raw route is no transfer.
        assert!(!is_session_transfer(
            &Method::DELETE,
            "/api/v1/agents/{agent}/raw/{*path}"
        ));
        // Listings are ordinary requests that must not count as activity.
        assert!(!is_session_transfer(
            &Method::GET,
            "/api/v1/agents/{agent}/ls/{*path}"
        ));
    }

    /// Keeps the link bypass limited to raw GETs that present a non-empty token parameter.
    #[test]
    fn only_token_bearing_raw_gets_bypass_authentication() {
        let token_uri: Uri = "/api/v1/agents/agent-1/raw/tmp/file?one_time_token=token"
            .parse()
            .expect("test URI must parse");
        // The handler must receive a token-bearing raw GET so it can validate the credential.
        assert!(is_one_time_token_raw_request(&Method::GET, &token_uri));
        // Token creation remains protected even if a caller adds a similarly named query parameter.
        assert!(!is_one_time_token_raw_request(&Method::POST, &token_uri));
        let missing_token_uri: Uri = "/api/v1/agents/agent-1/raw/tmp/file"
            .parse()
            .expect("test URI must parse");
        // Ordinary raw downloads still require a session or access token.
        assert!(!is_one_time_token_raw_request(
            &Method::GET,
            &missing_token_uri
        ));
        let neighboring_uri: Uri = "/api/v1/agents/agent-1/rawness?one_time_token=token"
            .parse()
            .expect("test URI must parse");
        // Neighboring route names cannot use the raw-download exception.
        assert!(!is_one_time_token_raw_request(
            &Method::GET,
            &neighboring_uri
        ));
    }
}
