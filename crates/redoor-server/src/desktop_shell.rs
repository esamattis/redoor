//! The control channel between the desktop app and its server sidecar: JSON lines on the
//! server's stdin and stdout.
//!
//! Only the process that started the server holds the other ends, so the channel needs no
//! secret, unlike anything reachable through the loopback port.

use std::fs::File;
use std::os::fd::AsFd;
use std::sync::Arc;

use anyhow::{Context, Result};
use redoor_core::{log, log_error};
use redoor_protocol::wire::log::Level;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::signal::unix::{Signal, SignalKind, signal};

use crate::http::desktop::DesktopMode;
use crate::http::restart::ServerStop;

/// What the app asks for.
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ShellRequest {
    /// A one-time sign-in link for the webview.
    Login {
        /// Path to open after the sign-in; `/` when absent.
        #[serde(default)]
        redirect: Option<String>,
        /// The user just confirmed a fresh sign-in in the app.
        #[serde(default)]
        fresh: bool,
    },
    /// Stop every device and exit.
    Shutdown,
}

/// What the server tells the app.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ShellMessage {
    /// The server accepts connections at `url`.
    Ready { url: String },
    /// The answer to a `login` request.
    Login { url: String },
}

/// The app's ends of stdin and stdout.
pub(crate) struct ShellChannel {
    input: BufReader<tokio::fs::File>,
    output: tokio::fs::File,
}

impl ShellChannel {
    /// Takes stdin and stdout for the channel, leaving `/dev/null` and stderr in their place.
    ///
    /// Replacing the descriptors keeps the channel clean no matter what: the log sink, every
    /// `println!` and every child process that inherits stdout end up on stderr, and no child
    /// can read the app's messages. Must run before anything else uses either stream.
    pub(crate) fn take_over_stdio() -> Result<Self> {
        let input = std::io::stdin().as_fd().try_clone_to_owned();
        let output = std::io::stdout().as_fd().try_clone_to_owned();
        let null = File::open("/dev/null").context("Failed to open /dev/null")?;
        nix::unistd::dup2_stdin(&null).context("Failed to replace stdin")?;
        nix::unistd::dup2_stdout(std::io::stderr()).context("Failed to replace stdout")?;
        Ok(Self {
            input: BufReader::new(tokio::fs::File::from_std(File::from(
                input.context("Failed to keep stdin for the desktop app")?,
            ))),
            output: tokio::fs::File::from_std(File::from(
                output.context("Failed to keep stdout for the desktop app")?,
            )),
        })
    }

    /// Announces the server and answers requests in order, until the app asks for a shutdown
    /// or is gone. Either way, or when the channel breaks, the server shuts down.
    pub(crate) async fn run(mut self, desktop: Arc<DesktopMode>, stop: ServerStop) {
        match self.serve(&desktop).await {
            Ok(()) => log!(
                Level::Info,
                "The desktop app asked for a shutdown or is gone; shutting down"
            ),
            Err(error) => log_error!(error, "Lost the desktop app; shutting down"),
        }
        stop.request_shutdown();
    }

    /// The conversation itself; returns when the server should shut down.
    async fn serve(&mut self, desktop: &DesktopMode) -> Result<()> {
        self.send(&ShellMessage::Ready {
            url: desktop.origin().to_string(),
        })
        .await?;
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = self
                .input
                .read_until(b'\n', &mut line)
                .await
                .context("Failed to read from the desktop app")?;
            if read == 0 {
                return Ok(());
            }
            match serde_json::from_slice(&line) {
                Ok(ShellRequest::Shutdown) => return Ok(()),
                Ok(ShellRequest::Login { redirect, fresh }) => {
                    let url = desktop.create_login_url(redirect.as_deref(), fresh)?;
                    self.send(&ShellMessage::Login { url }).await?;
                }
                Err(error) => log!(
                    Level::Warning,
                    "Ignoring an unknown message of the desktop app: {error}"
                ),
            }
        }
    }

    /// Writes one message as a line.
    async fn send(&mut self, message: &ShellMessage) -> Result<()> {
        let mut line = serde_json::to_vec(message)?;
        line.push(b'\n');
        self.output.write_all(&line).await?;
        self.output.flush().await?;
        Ok(())
    }
}

/// SIGTERM and SIGINT, which end a desktop server as cleanly as the app's own request.
pub(crate) struct TerminationSignals {
    terminate: Signal,
    interrupt: Signal,
}

impl TerminationSignals {
    /// Starts catching the signals. Called before any device starts, since the default action
    /// would leave the daemons behind.
    pub(crate) fn listen() -> std::io::Result<Self> {
        Ok(Self {
            terminate: signal(SignalKind::terminate())?,
            interrupt: signal(SignalKind::interrupt())?,
        })
    }

    /// Requests a shutdown on the first signal; further ones change nothing.
    pub(crate) async fn run(mut self, stop: ServerStop) {
        let name = tokio::select! {
            _ = self.terminate.recv() => "SIGTERM",
            _ = self.interrupt.recv() => "SIGINT",
        };
        log!(Level::Info, "Received {name}; shutting down");
        stop.request_shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wire format is a contract with the separately built app.
    #[test]
    fn messages_have_the_agreed_format() {
        let parse = |line: &str| serde_json::from_str::<ShellRequest>(line).ok();
        // Both fields of a login are optional.
        assert_eq!(
            parse(r#"{"type":"login"}"#),
            Some(ShellRequest::Login {
                redirect: None,
                fresh: false
            })
        );
        assert_eq!(
            parse(r#"{"type":"login","redirect":"/a?b#c","fresh":true}"#),
            Some(ShellRequest::Login {
                redirect: Some("/a?b#c".to_string()),
                fresh: true
            })
        );
        assert_eq!(
            parse(r#"{"type":"shutdown"}"#),
            Some(ShellRequest::Shutdown)
        );
        // Messages of a newer app are not understood, which the caller ignores.
        assert_eq!(parse(r#"{"type":"future"}"#), None);
        // The app matches on these exact shapes.
        assert_eq!(
            serde_json::to_string(&ShellMessage::Ready {
                url: "http://127.0.0.1:1".to_string()
            })
            .expect("JSON"),
            r#"{"type":"ready","url":"http://127.0.0.1:1"}"#
        );
        assert_eq!(
            serde_json::to_string(&ShellMessage::Login {
                url: "u".to_string()
            })
            .expect("JSON"),
            r#"{"type":"login","url":"u"}"#
        );
    }
}
