//! Messages on the sidecar's stdin and stdout, one JSON object per line.
//!
//! No other process can use these pipes, which is why sign-in URLs travel here without a
//! shared secret. The server side is described under "Control channel" in `plans/desktop-app.md`.

use serde::{Deserialize, Serialize};
use tauri::Url;

/// What a page needs from a sign-in, taken from the `/login` URL it tried to open.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LoginRequest {
    /// Path to continue at; the server picks `/` without one.
    pub redirect: Option<String>,
    /// Marks the session as just confirmed by the user, which creating access tokens needs.
    pub fresh: bool,
}

/// Commands the shell sends to the server.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerCommand<'a> {
    /// Asks for a one-time sign-in URL.
    Login {
        /// Left out instead of `null`, so the server uses its default.
        #[serde(skip_serializing_if = "Option::is_none")]
        redirect: Option<&'a str>,
        /// See [`LoginRequest::fresh`].
        fresh: bool,
    },
    /// Stops the server with every device and terminal it started.
    Shutdown,
}

impl ServerCommand<'_> {
    /// Encodes the command with the newline that ends it on the channel.
    pub fn to_line(&self) -> String {
        let mut line =
            serde_json::to_string(self).expect("commands contain only strings and booleans");
        line.push('\n');
        line
    }
}

/// Messages the server sends to the shell.
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    /// The server accepts connections at this origin.
    Ready {
        /// Loopback origin of this run; the port can change between runs.
        url: Url,
    },
    /// Answers the oldest unanswered [`ServerCommand::Login`].
    Login {
        /// Works once and for a short time.
        url: Url,
    },
}

impl ServerMessage {
    /// Reads one line. The caller logs and ignores failures, so a newer server cannot break the app.
    pub fn parse(line: &str) -> serde_json::Result<Self> {
        serde_json::from_str(line)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_single_lines_in_the_agreed_shape() {
        let login = ServerCommand::Login {
            redirect: Some("/a?b=\"c\"\n#d"),
            fresh: true,
        };
        // A newline inside the redirect would otherwise split the message in two.
        assert_eq!(
            login.to_line(),
            "{\"type\":\"login\",\"redirect\":\"/a?b=\\\"c\\\"\\n#d\",\"fresh\":true}\n"
        );
        let plain = ServerCommand::Login {
            redirect: None,
            fresh: false,
        };
        // The server's default redirect only applies when the field is missing.
        assert_eq!(plain.to_line(), "{\"type\":\"login\",\"fresh\":false}\n");
        // Shutdown carries no fields.
        assert_eq!(
            ServerCommand::Shutdown.to_line(),
            "{\"type\":\"shutdown\"}\n"
        );
    }

    #[test]
    fn reads_server_messages_and_rejects_others() {
        // The origin is what every navigation decision is based on.
        assert_eq!(
            ServerMessage::parse(r#"{"type":"ready","url":"http://127.0.0.1:41234"}"#).unwrap(),
            ServerMessage::Ready {
                url: Url::parse("http://127.0.0.1:41234").unwrap()
            }
        );
        // Fields added by a newer server must not break the shell.
        assert!(
            ServerMessage::parse(r#"{"type":"login","url":"http://127.0.0.1:1/x","new":1}"#)
                .is_ok()
        );
        // Unknown and malformed lines are errors the caller can skip.
        for line in ["", "hello", r#"{"type":"other"}"#, r#"{"type":"ready"}"#] {
            assert!(ServerMessage::parse(line).is_err(), "{line:?}");
        }
    }
}
