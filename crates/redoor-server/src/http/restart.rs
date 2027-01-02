//! REST endpoint and upgrade signal that validate the config file and restart the server in place.

use std::sync::Arc;

use axum::{Json, extract::State, http::StatusCode, response::IntoResponse};
use redoor_core::log;
use redoor_protocol::api::{ErrorResponse, server::RestartResponse};
use redoor_protocol::wire::log::Level;
use tokio::sync::watch;

use super::state::ServerState;
use redoor_core::config::{parse_config_file, require_server_section};

/// Why a restart request was not accepted.
#[derive(Debug, thiserror::Error)]
pub(crate) enum RestartRefused {
    /// The restarted process would fail to start with the current file.
    #[error("Invalid config, not restarting: {0}")]
    InvalidConfig(redoor_core::config::ConfigError),
    /// The configured TLS certificate files cannot be loaded, so the restarted process could
    /// not listen.
    #[error("Invalid TLS certificate, not restarting: {0:#}")]
    InvalidTls(anyhow::Error),
    /// The server is already stopping.
    #[error("Restart already in progress")]
    InProgress,
}

/// Why the server stops serving, which decides what follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopReason {
    /// Another process takes over at once: managed daemons keep running with their shells.
    Restart,
    /// The desktop app quits: every managed daemon is stopped too.
    Shutdown,
}

/// Asks the server to stop serving and tells its main loop why.
#[derive(Clone)]
pub(crate) struct ServerStop(Arc<watch::Sender<Option<StopReason>>>);

impl ServerStop {
    /// A server nobody asked to stop yet.
    pub(crate) fn new() -> Self {
        Self(Arc::new(watch::Sender::new(None)))
    }

    /// Requests a restart; false when the server is already stopping.
    fn request_restart(&self) -> bool {
        self.0.send_if_modified(|reason| {
            let first = reason.is_none();
            if first {
                *reason = Some(StopReason::Restart);
            }
            first
        })
    }

    /// Requests a shutdown, which overrides a restart in progress: the desktop app is gone or
    /// quitting, so nobody would start the server again.
    pub(crate) fn request_shutdown(&self) {
        self.0.send_replace(Some(StopReason::Shutdown));
    }

    /// Why the server stops, if it does.
    pub(crate) fn reason(&self) -> Option<StopReason> {
        *self.0.borrow()
    }

    /// Waits until the server should stop.
    pub(crate) async fn requested(&self) {
        // Cannot fail: `self` holds the sender.
        let _ = self.0.subscribe().wait_for(Option::is_some).await;
    }

    /// Waits until the server should shut down.
    pub(crate) async fn shutdown_requested(&self) {
        let _ = self
            .0
            .subscribe()
            .wait_for(|reason| *reason == Some(StopReason::Shutdown))
            .await;
    }
}

impl ServerState {
    /// Validates config.toml then stops serving so startup re-execs and applies it.
    ///
    /// Shared by the REST route and the `redoor upgrade` signal so both refuse a bad edit
    /// before any shutdown, instead of taking the running process down.
    pub(crate) async fn request_restart(&self) -> Result<(), RestartRefused> {
        let config = self
            .validate_restart_config()
            .await
            .map_err(RestartRefused::InvalidConfig)?;
        if let Some(config) = config {
            Self::validate_restart_tls(&config)
                .await
                .map_err(RestartRefused::InvalidTls)?;
        }
        if !self.stop.request_restart() {
            return Err(RestartRefused::InProgress);
        }
        Ok(())
    }

    /// Checks that a restarted process would start with the current config.toml and returns
    /// it; `None` in desktop mode, which has none.
    pub(crate) async fn validate_restart_config(
        &self,
    ) -> Result<Option<redoor_core::config::RedoorConfig>, redoor_core::config::ConfigError> {
        let Some(config_path) = &self.config_path else {
            return Ok(None);
        };
        let config = parse_config_file(config_path).await?;
        require_server_section(&config)?;
        // Startup would refuse colliding managed names, so refuse them before shutting down.
        config.validate_managed_agent_names(config_path)?;
        Ok(Some(config))
    }

    /// Checks that operator-provided certificate files load, since a wrong path or a key that
    /// does not fit would leave the restarted server unable to listen at all.
    ///
    /// A self-signed certificate is not checked: startup creates it whenever it is unusable.
    async fn validate_restart_tls(
        config: &redoor_core::config::RedoorConfig,
    ) -> anyhow::Result<()> {
        let Some(redoor_core::config::ServerTls::Files { cert, key }) = config
            .server
            .as_ref()
            .and_then(|server| server.tls.as_ref())
        else {
            return Ok(());
        };
        crate::tls::ServerCertificate::files(cert, key)
            .acceptor()
            .await?;
        Ok(())
    }

    /// Restarts in place each time `redoor upgrade` sends the re-exec signal.
    ///
    /// A refused request keeps listening so a fixed config can be applied by the next upgrade
    /// without restarting the server by other means first.
    pub(crate) fn restart_on_reexec_signal(self, mut requests: tokio::signal::unix::Signal) {
        tokio::spawn(async move {
            while requests.recv().await.is_some() {
                log!(Level::Info, "Re-exec signal received; restarting server");
                match self.request_restart().await {
                    Ok(()) => return,
                    Err(error) => log!(Level::Warning, "Re-exec signal ignored: {error}"),
                }
            }
        });
    }
}

/// Validates config.toml then asks the process to restart so startup
/// applies the file from scratch (agents, auth, bind/port/log).
///
/// Parse errors are rejected with 400 before any shutdown so a bad edit
/// cannot take the running process down. Concurrent restarts get 409.
pub(crate) async fn restart_server_handler(State(state): State<ServerState>) -> impl IntoResponse {
    log!(Level::Info, "Server restart requested");
    match state.request_restart().await {
        Ok(()) => Json(RestartResponse { restarting: true }).into_response(),
        Err(error) => {
            let status = match error {
                RestartRefused::InvalidConfig(_) | RestartRefused::InvalidTls(_) => {
                    StatusCode::BAD_REQUEST
                }
                RestartRefused::InProgress => StatusCode::CONFLICT,
            };
            (
                status,
                Json(ErrorResponse {
                    code: None,
                    error: error.to_string(),
                }),
            )
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only the first restart counts, while a shutdown overrides a restart already running.
    #[tokio::test]
    async fn a_shutdown_overrides_a_restart() {
        let stop = ServerStop::new();
        // A running server has no reason to stop.
        assert_eq!(stop.reason(), None);
        assert!(stop.request_restart());
        // A second restart is reported as a conflict.
        assert!(!stop.request_restart());
        stop.requested().await;
        assert_eq!(stop.reason(), Some(StopReason::Restart));
        stop.request_shutdown();
        stop.shutdown_requested().await;
        // The app quit, so the devices must be stopped after all ...
        assert_eq!(stop.reason(), Some(StopReason::Shutdown));
        // ... and nothing turns that back into a restart.
        assert!(!stop.request_restart());
        assert_eq!(stop.reason(), Some(StopReason::Shutdown));
    }
}
