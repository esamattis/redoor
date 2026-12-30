//! REST endpoint that downloads several entries of one directory as a single archive.

use axum::{
    extract::{Path, Query, State as AxumState},
    response::Response,
};
use redoor_protocol::{
    api::git::revision::validate_revision,
    wire::{command::Command, request},
};
use serde::Deserialize;

use super::{
    access::ResolvedDevice,
    agent_helpers::{AgentFilePath, absolute_path_from_url},
    error::ApiError,
    raw::stream_archive,
    state::ServerState,
};

/// Names the downloaded entries in the URL, because a file dragged out of the browser is
/// fetched with a plain GET that cannot carry a body.
#[derive(Deserialize)]
pub(crate) struct SelectionQuery {
    /// Entry names joined with `/`, the one printable character no file name can contain.
    names: String,
    /// Reads the entries as committed at this revision instead of from the working tree.
    rev: Option<String>,
}

impl SelectionQuery {
    /// Splits the names, refusing any that would reach outside the directory.
    fn entry_names(&self) -> Result<Vec<String>, ApiError> {
        self.names
            .split('/')
            .map(|name| match name {
                "" | "." | ".." => Err(ApiError::bad_request("Invalid entry name in selection")),
                name => Ok(name.to_string()),
            })
            .collect()
    }
}

/// Route: `GET /api/v1/agents/{agent}/selection[/{*path}]?names=a/b[&rev=]`.
///
/// Streams the named entries of the directory at `path` as one gzip-compressed tar.
pub(crate) async fn selection_download_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    Path(params): Path<AgentFilePath>,
    Query(query): Query<SelectionQuery>,
    AxumState(state): AxumState<ServerState>,
) -> Result<Response, ApiError> {
    let directory = absolute_path_from_url(params.path.unwrap_or_default());
    let names = query.entry_names()?;
    if let Some(rev) = &query.rev {
        validate_revision(rev).map_err(ApiError::bad_request)?;
    }
    // Named apart from the archive of the whole directory, which holds different content.
    let archive_name = match directory.rsplit('/').next() {
        Some(name) if !name.is_empty() => format!("{name}-selection.tar.gz"),
        _ => "selection.tar.gz".to_string(),
    };
    let command = Command::SelectionDownload(request::SelectionDownload {
        directory: directory.clone(),
        names,
        rev: query.rev,
    });
    stream_archive(state, agent_id, directory, archive_name, command).await
}
