//! REST endpoints that create, edit and remove server-managed local and SSH agents in each
//! user's `agents.json`.

use crate::actors::router::{RouterMsg, UnregisterManagedAgentRequest};
use crate::workspaces::AgentKey;
use axum::{Extension, Json, extract::State as AxumState, http::StatusCode};
use redoor_protocol::api::agents::{
    AgentConnectionStatus, AgentInfoResponse, CreateLocalAgentRequest, CreateLocalAgentResponse,
    CreateSshAgentRequest, CreateSshAgentResponse, DeleteManagedAgentResponse,
    DeleteSshAgentRequest, ManagedLocalAgentConfigurationResponse,
    ManagedSshAgentConfigurationResponse, UpdateLocalAgentRequest, UpdateLocalAgentResponse,
    UpdateSshAgentRequest, UpdateSshAgentResponse,
};
use redoor_protocol::ids::{AgentId, validate_device_name};

use redoor_core::config::{AgentConfig, LocalAgentConfig, SshBackedAgentConfig};

use super::{
    access::{Principal, ResolvedDevice},
    agents::list_agent_snapshots,
    error::ApiError,
    state::ServerState,
};

/// Route: `POST /api/v1/agents` persists and immediately registers one SSH-backed agent.
pub(crate) async fn create_ssh_agent_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<CreateSshAgentRequest>,
) -> Result<(StatusCode, Json<CreateSshAgentResponse>), ApiError> {
    let agent = create_ssh_agent(&state, principal.owner(), request).await?;
    Ok((StatusCode::CREATED, Json(CreateSshAgentResponse { agent })))
}

/// Route: `GET /api/v1/agents/{agent}/configuration` returns editable SSH fields.
pub(crate) async fn get_ssh_agent_configuration_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
) -> Result<Json<ManagedSshAgentConfigurationResponse>, ApiError> {
    let config = find_ssh_agent(&state, &agent_id).await?;
    let has_pinned_host_key = state
        .ssh_keys_for(agent_id.owner())?
        .pinned_host_key(&agent_id.id)
        .await
        .map_err(internal_error)?
        .is_some();
    Ok(Json(ManagedSshAgentConfigurationResponse {
        has_pinned_host_key,
        ..ManagedSshAgentConfigurationResponse::from(config)
    }))
}

/// Route: `PUT /api/v1/agents/{agent}` replaces one stopped SSH-backed entry.
pub(crate) async fn update_ssh_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
    Json(request): Json<UpdateSshAgentRequest>,
) -> Result<Json<UpdateSshAgentResponse>, ApiError> {
    super::ssh_keys::complete_operation(async move {
        let agent = update_ssh_agent(&state, &agent_id, request).await?;
        Ok(Json(UpdateSshAgentResponse { agent }))
    })
    .await
}

/// Route: `DELETE /api/v1/agents/{agent}` removes one stopped SSH-backed entry. The
/// optional body carries an encrypted managed key's file key, so its line can be removed
/// from the device.
pub(crate) async fn delete_ssh_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
    request: Option<Json<DeleteSshAgentRequest>>,
) -> Result<Json<DeleteManagedAgentResponse>, ApiError> {
    let request = request.map(|Json(request)| request).unwrap_or_default();
    super::ssh_keys::complete_operation(async move {
        delete_managed_agent(
            &state,
            &agent_id,
            ManagedAgentKind::Ssh,
            request.current_file_key.as_deref(),
        )
        .await?;
        Ok(Json(DeleteManagedAgentResponse { deleted: true }))
    })
    .await
}

/// Route: `POST /api/v1/local-agents` persists and immediately registers one local agent.
pub(crate) async fn create_local_agent_handler(
    AxumState(state): AxumState<ServerState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<CreateLocalAgentRequest>,
) -> Result<(StatusCode, Json<CreateLocalAgentResponse>), ApiError> {
    let agent = create_local_agent(&state, principal.owner(), request).await?;
    Ok((
        StatusCode::CREATED,
        Json(CreateLocalAgentResponse { agent }),
    ))
}

/// Route: `DELETE /api/v1/local-agents/{agent}` removes one stopped local TOML entry.
pub(crate) async fn delete_local_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
) -> Result<Json<DeleteManagedAgentResponse>, ApiError> {
    super::ssh_keys::complete_operation(async move {
        delete_managed_agent(&state, &agent_id, ManagedAgentKind::Local, None).await?;
        Ok(Json(DeleteManagedAgentResponse { deleted: true }))
    })
    .await
}

/// Route: `GET /api/v1/local-agents/{agent}/configuration` returns editable local TOML fields.
pub(crate) async fn get_local_agent_configuration_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
) -> Result<Json<ManagedLocalAgentConfigurationResponse>, ApiError> {
    let config = find_local_agent(&state, &agent_id).await?;
    Ok(Json(ManagedLocalAgentConfigurationResponse::from(config)))
}

/// Route: `PUT /api/v1/local-agents/{agent}` replaces one stopped local TOML entry.
pub(crate) async fn update_local_agent_handler(
    ResolvedDevice(agent_id): ResolvedDevice,
    AxumState(state): AxumState<ServerState>,
    Json(request): Json<UpdateLocalAgentRequest>,
) -> Result<Json<UpdateLocalAgentResponse>, ApiError> {
    let agent = update_local_agent(&state, &agent_id, request).await?;
    Ok(Json(UpdateLocalAgentResponse { agent }))
}

/// Serializes persistence and runtime registration so effective names stay unique.
///
/// The server owns managed ids, so the id is generated here and never taken from the request.
async fn create_ssh_agent(
    state: &ServerState,
    owner: &str,
    request: CreateSshAgentRequest,
) -> Result<AgentInfoResponse, ApiError> {
    let mut config = validate_request(request)?;
    let agent_id = AgentId::generate();
    let agent_key = AgentKey::new(owner, agent_id.clone());
    config.id = Some(agent_id);
    let agent_config = AgentConfig::SshBacked(config.clone());
    let name = agent_config.effective_name();
    let _edit_guard = state.config_edit_lock.lock().await;

    let registered_id = with_name_reserved(state, &agent_key, &name, async {
        state
            .user_agents
            .append_ssh(owner, config.clone())
            .await
            .map_err(internal_error)?;
        state
            .launcher
            .register(
                owner,
                agent_config,
                &state.watchdog_registry,
                &state.router_ref,
            )
            .await
            .map_err(internal_error)
    })
    .await?;

    Ok(stopped_agent_response(
        registered_id,
        name,
        None,
        Some(config.target),
    ))
}

/// Replaces durable and runtime configuration while the old supervisor is dormant.
///
/// The request rebuilds the whole entry, so the id is carried over from the stored entry
/// like the password; dropping it would make the next start assign a new id and silently
/// break every token scope that refers to the device. `managed_ssh_key` is carried over the same
/// way, otherwise any edit, even a rename, would drop the managed key and fall back to the
/// server user's credentials.
/// `terminal_env` too, because it has its own endpoint and the form never sends it.
///
/// A new username points at another account where the key is not installed, so the key is
/// dropped but the pinned host key stays (same machine). A new target may be another
/// machine, so the pin is dropped too and the next setup asks for confirmation again.
async fn update_ssh_agent(
    state: &ServerState,
    agent_id: &AgentKey,
    request: UpdateSshAgentRequest,
) -> Result<AgentInfoResponse, ApiError> {
    let clear_password = request.clear_password.unwrap_or(false);
    let mut config = validate_update_request(request)?;
    let _operation = state.ssh_key_operations.begin(&agent_id.id)?;
    // A pending manual SSH key setup was generated for the old settings.
    state.manual_ssh_keys.discard(&agent_id.id);
    let _edit_guard = state.config_edit_lock.lock().await;
    let existing_config = find_ssh_agent(state, agent_id).await?;
    config.id = existing_config.id.clone();
    // Edited on its own endpoint, so the form never sends it.
    config.terminal_env = existing_config.terminal_env.clone();
    config.password = apply_password_update(
        config.password,
        clear_password,
        existing_config.password.clone(),
    );
    let target_changed = config.target != existing_config.target;
    let username_changed = config.username != existing_config.username;
    config.managed_ssh_key =
        existing_config.managed_ssh_key && !target_changed && !username_changed;
    if config.managed_ssh_key && config.password.is_some() {
        return Err(ApiError::bad_request(
            "This device logs in with a managed SSH key; remove the key before setting a password",
        ));
    }
    let agent_config = AgentConfig::SshBacked(config.clone());
    let name = agent_config.effective_name();
    // The daemon keeps its namespace (the id does not change), so the new entry's first
    // ensure step replaces it through its spec hash. New connection settings may reach
    // another device or account, though, so the old daemon is stopped with the old ones,
    // prepared before the held key is released. It runs in the background once the old
    // supervisor is gone, like a delete's cleanup, because removing the supervisor would
    // cancel a stop it was still running.
    let connection_changed =
        target_changed || username_changed || config.ssh_port != existing_config.ssh_port;
    let stop = if connection_changed {
        state
            .launcher
            .remote_job(
                agent_id.owner(),
                &AgentConfig::SshBacked(existing_config.clone()),
                crate::ssh::ManagedRemoteAction::Stop,
            )
            .await
    } else {
        None
    };
    with_name_reserved(state, agent_id, &name, async {
        stop_for_configuration_change(state, agent_id).await?;
        state
            .user_agents
            .edit_ssh(agent_id.owner(), &agent_id.id, Some(config.clone()))
            .await
            .map_err(internal_error)?;
        replace_runtime_agent(state, agent_id, agent_config, stop).await
    })
    .await?;
    // Deleted only after the config stopped pointing at them: the key is not installed for
    // the new target or login.
    if target_changed {
        state
            .ssh_keys_for(agent_id.owner())?
            .delete_device(&agent_id.id)
            .await
            .map_err(internal_error)?;
    } else if username_changed {
        // Also clears a key file a crashed setup may have left without the config using it.
        state
            .ssh_keys_for(agent_id.owner())?
            .delete_keys(&agent_id.id)
            .await
            .map_err(internal_error)?;
    }
    Ok(stopped_agent_response(
        agent_id.id.clone(),
        name,
        None,
        Some(config.target),
    ))
}

/// Serializes persistence and runtime registration so effective names stay unique.
///
/// The server owns managed ids, so the id is generated here and never taken from the request.
async fn create_local_agent(
    state: &ServerState,
    owner: &str,
    request: CreateLocalAgentRequest,
) -> Result<AgentInfoResponse, ApiError> {
    let mut config = validate_local_request(request)?;
    let agent_id = AgentId::generate();
    let agent_key = AgentKey::new(owner, agent_id.clone());
    config.id = Some(agent_id);
    let agent_config = AgentConfig::Local(config.clone());
    let name = agent_config.effective_name();
    let _edit_guard = state.config_edit_lock.lock().await;

    let registered_id = with_name_reserved(state, &agent_key, &name, async {
        state
            .user_agents
            .append_local(owner, config.clone())
            .await
            .map_err(internal_error)?;
        state
            .launcher
            .register(
                owner,
                agent_config,
                &state.watchdog_registry,
                &state.router_ref,
            )
            .await
            .map_err(internal_error)
    })
    .await?;

    Ok(stopped_agent_response(
        registered_id,
        name,
        config.home,
        None,
    ))
}

/// Replaces durable and runtime local configuration while the old supervisor is dormant.
///
/// Carries the stored id and terminal variables over for the same reason as
/// [`update_ssh_agent`].
async fn update_local_agent(
    state: &ServerState,
    agent_id: &AgentKey,
    request: UpdateLocalAgentRequest,
) -> Result<AgentInfoResponse, ApiError> {
    let mut config = validate_local_update_request(request)?;
    let _edit_guard = state.config_edit_lock.lock().await;
    let existing_config = find_local_agent(state, agent_id).await?;
    config.id = existing_config.id;
    // Edited on its own endpoint, so the form never sends it.
    config.terminal_env = existing_config.terminal_env;
    let agent_config = AgentConfig::Local(config.clone());
    let name = agent_config.effective_name();
    with_name_reserved(state, agent_id, &name, async {
        stop_for_configuration_change(state, agent_id).await?;
        state
            .user_agents
            .edit_local(agent_id.owner(), &agent_id.id, Some(config.clone()))
            .await
            .map_err(internal_error)?;
        replace_runtime_agent(state, agent_id, agent_config, None).await
    })
    .await?;
    Ok(stopped_agent_response(
        agent_id.id.clone(),
        name,
        config.home,
        None,
    ))
}

/// Deletes durable configuration only after confirming no managed process is running.
///
/// `current_file_key` unlocks an encrypted managed key, so its line can be removed from the
/// device; the credential is resolved before the device is stopped, which releases a held
/// key.
async fn delete_managed_agent(
    state: &ServerState,
    agent_id: &AgentKey,
    expected_kind: ManagedAgentKind,
    current_file_key: Option<&str>,
) -> Result<(), ApiError> {
    let _operation = state.ssh_key_operations.begin(&agent_id.id)?;
    // A deleted device's pending manual SSH key setup can never be confirmed.
    state.manual_ssh_keys.discard(&agent_id.id);
    let _edit_guard = state.config_edit_lock.lock().await;
    let configured = find_configured_agent(state, agent_id).await?;
    if let Some(config) = &configured {
        if !expected_kind.matches_config(config) {
            return Err(expected_kind.not_found(&agent_id.id));
        }
    } else {
        let inventory = list_agent_snapshots(state, agent_id.owner()).await?;
        let retained = inventory
            .iter()
            .find(|agent| agent.id == agent_id.id && agent.configuration_editable);
        if !retained.is_some_and(|agent| expected_kind.matches_inventory(agent)) {
            return Err(expected_kind.not_found(&agent_id.id));
        }
    }

    let removal = match &configured {
        Some(AgentConfig::SshBacked(config)) if config.managed_ssh_key => {
            let device =
                super::ssh_keys::managed_key_device_for(state, agent_id.owner(), config.clone())?;
            let credential = super::ssh_keys::removal_credential(
                state,
                agent_id.owner(),
                &device,
                current_file_key,
            )
            .await?;
            Some((device, credential))
        }
        _ => None,
    };
    // Prepared before the held key is released, so a deleted device's daemon and namespace
    // can still be removed with an encrypted key.
    let cleanup = match &configured {
        Some(config) => {
            state
                .launcher
                .remote_job(
                    agent_id.owner(),
                    config,
                    crate::ssh::ManagedRemoteAction::Remove,
                )
                .await
        }
        None => None,
    };
    stop_for_configuration_change(state, agent_id).await?;
    match &configured {
        Some(AgentConfig::SshBacked(_)) => {
            state
                .user_agents
                .edit_ssh(agent_id.owner(), &agent_id.id, None)
                .await
                .map_err(internal_error)?;
        }
        Some(AgentConfig::Local(_)) => {
            state
                .user_agents
                .edit_local(agent_id.owner(), &agent_id.id, None)
                .await
                .map_err(internal_error)?;
        }
        None => {}
    }
    let runtime_result = unregister_runtime_agent(state, agent_id, cleanup).await;
    // Remote cleanup must follow route ownership, lifecycle checks and persistence, so a
    // rejected deletion or failed write cannot revoke a device that still exists.
    drop(_edit_guard);
    // Like the "Remove key" action, and after the lock, because reaching the device
    // includes network round trips and the lock blocks every device start. Best effort:
    // the device may be gone for good, and its private key is deleted with it either way,
    // so a line left behind can no longer be used.
    if let Some((device, credential)) = removal
        && let Some(error) = device.remove_from_device(credential.as_ref()).await
    {
        redoor_core::log_failure!(
            Level::Warn,
            "Deleting a device whose SSH key could not be removed from it: device={}, error={}",
            agent_id,
            error
        );
    }
    // A deleted device's keys and pins must never be picked up by a later device; ids are
    // never reused, so this only keeps the data dir tidy.
    state
        .ssh_keys_for(agent_id.owner())?
        .delete_device(&agent_id.id)
        .await
        .map_err(internal_error)?;
    runtime_result
}

/// Distinguishes route ownership so SSH and local resources cannot delete each other.
#[derive(Clone, Copy)]
enum ManagedAgentKind {
    Ssh,
    Local,
}

impl ManagedAgentKind {
    /// Matches durable configuration before any destructive operation begins.
    fn matches_config(self, config: &AgentConfig) -> bool {
        matches!(
            (self, config),
            (Self::Ssh, AgentConfig::SshBacked(_)) | (Self::Local, AgentConfig::Local(_))
        )
    }

    /// Recovers the resource kind from retained inventory during an idempotent delete retry.
    fn matches_inventory(self, agent: &AgentInfoResponse) -> bool {
        match self {
            Self::Ssh => agent.ssh_target.is_some(),
            Self::Local => agent.ssh_target.is_none(),
        }
    }

    /// Uses resource-specific wording so a cross-kind route does not reveal another collection.
    fn not_found(self, agent_id: &AgentId) -> ApiError {
        let kind = match self {
            Self::Ssh => "SSH",
            Self::Local => "local",
        };
        ApiError::not_found(format!("Managed {kind} agent '{agent_id}' was not found"))
    }
}

/// Swaps the dormant supervisor and inventory row for ones built from the new entry;
/// `cleanup` runs on the device in the background once the old supervisor is gone.
///
/// The id stays the same, so a retry after a partial failure simply runs this again: removing
/// an already removed supervisor and row is a no-op.
pub(super) async fn replace_runtime_agent(
    state: &ServerState,
    agent_id: &AgentKey,
    config: AgentConfig,
    cleanup: Option<crate::watchdog::RemoteJob>,
) -> Result<(), ApiError> {
    unregister_runtime_agent(state, agent_id, cleanup).await?;
    state
        .launcher
        .register(
            agent_id.owner(),
            config,
            &state.watchdog_registry,
            &state.router_ref,
        )
        .await
        .map_err(internal_error)?;
    Ok(())
}

/// Removes the dormant supervisor and retained router inventory together. A replaced or
/// removed supervisor no longer runs the device, so its held SSH key is dropped too.
/// `cleanup`, for a deleted device, removes its daemon and namespace in the background.
async fn unregister_runtime_agent(
    state: &ServerState,
    agent_id: &AgentKey,
    cleanup: Option<crate::watchdog::RemoteJob>,
) -> Result<(), ApiError> {
    state
        .watchdog_registry
        .remove_stopped(&agent_id.watchdog_key(), cleanup)?;
    state.held_ssh_keys.release(&agent_id.id);
    state
        .launcher
        .forget_daemon_key(agent_id)
        .await
        .map_err(internal_error)?;
    state
        .router_ref
        .request(|reply| {
            RouterMsg::UnregisterManagedAgent(UnregisterManagedAgentRequest {
                agent_id: agent_id.clone(),
                reply,
            })
        })
        .await
        .map_err(|error| {
            ApiError::internal(format!("Failed to unregister managed inventory: {error}"))
        })
}

/// Settles any delayed start before persistence while the shared edit lock blocks new starts.
///
/// The device's held SSH key is dropped first: an edited, deleted or rekeyed device must be
/// unlocked again by the next browser Start. A connected daemon ends through its connection.
pub(super) async fn stop_for_configuration_change(
    state: &ServerState,
    agent_id: &AgentKey,
) -> Result<(), ApiError> {
    state.held_ssh_keys.release(&agent_id.id);
    let Some(handle) = state.watchdog_registry.lookup(&agent_id.watchdog_key()) else {
        // A retry after persist+remove must not 404 just because the supervisor is already gone.
        return Ok(());
    };
    match tokio::time::timeout(std::time::Duration::from_secs(10), handle.shutdown(None)).await {
        Ok(Ok(())) => Ok(()),
        // A dead supervisor channel means the previous attempt already tore the task down.
        Ok(Err(_)) => Ok(()),
        Err(_) => Err(ApiError::status(
            StatusCode::GATEWAY_TIMEOUT,
            format!("Timed out stopping managed agent: {agent_id}"),
        )),
    }
}

/// Reloads the source of truth so edits include values unavailable in public inventory.
pub(super) async fn find_ssh_agent(
    state: &ServerState,
    agent_id: &AgentKey,
) -> Result<SshBackedAgentConfig, ApiError> {
    match find_configured_agent(state, agent_id).await? {
        Some(AgentConfig::SshBacked(config)) => Ok(config),
        Some(AgentConfig::Local(_)) | None => Err(ApiError::not_found(format!(
            "Managed SSH agent '{}' was not found",
            agent_id.id
        ))),
    }
}

/// Reloads local fields and refuses to treat an SSH row as a local edit.
async fn find_local_agent(
    state: &ServerState,
    agent_id: &AgentKey,
) -> Result<LocalAgentConfig, ApiError> {
    match find_configured_agent(state, agent_id).await? {
        Some(AgentConfig::Local(config)) => Ok(config),
        Some(AgentConfig::SshBacked(_)) | None => Err(ApiError::not_found(format!(
            "Managed local agent '{}' was not found",
            agent_id.id
        ))),
    }
}

/// Distinguishes a missing row from a local entry so SSH APIs cannot mutate non-SSH agents.
pub(crate) async fn find_configured_agent(
    state: &ServerState,
    agent_id: &AgentKey,
) -> Result<Option<AgentConfig>, ApiError> {
    let agents = state
        .user_agents
        .list(agent_id.owner())
        .await
        .map_err(internal_error)?;
    Ok(agents
        .into_iter()
        .find(|config| config.id() == Some(&agent_id.id)))
}

/// Runs a create or rename while the router holds `name` for `agent_id`.
///
/// The edit stops the agent and rewrites the config before the inventory row carries the
/// new name; the reservation keeps a standalone agent from taking the name in that window,
/// so a name in a request always points to exactly one device. The reservation is dropped
/// afterwards either way: on success the managed row holds the name itself.
pub(super) async fn with_name_reserved<T>(
    state: &ServerState,
    agent_id: &AgentKey,
    name: &str,
    operation: impl std::future::Future<Output = Result<T, ApiError>>,
) -> Result<T, ApiError> {
    let reserved = state
        .router_ref
        .request(|reply| RouterMsg::ReserveName {
            agent_id: agent_id.clone(),
            name: name.to_string(),
            reply,
        })
        .await?;
    if let Err(holder) = reserved {
        return Err(ApiError::conflict(format!(
            "Device name '{name}' is already used by device '{holder}'"
        )));
    }
    let result = operation.await;
    // Best effort: a stopped router has no reservations left to release.
    let _ = state
        .router_ref
        .send_async(RouterMsg::ReleaseName {
            agent_id: agent_id.clone(),
        })
        .await;
    result
}

/// Maps unexpected persistence/runtime failures to one consistent REST error shape.
fn internal_error(error: impl std::fmt::Display) -> ApiError {
    ApiError::internal(error.to_string())
}

/// Builds the public dormant projection shared by create and update responses.
fn stopped_agent_response(
    agent_id: AgentId,
    name: String,
    home: Option<String>,
    ssh_target: Option<String>,
) -> AgentInfoResponse {
    AgentInfoResponse {
        id: agent_id,
        name,
        cwd: home,
        managed: true,
        configuration_editable: true,
        ssh_target,
        status: AgentConnectionStatus::Stopped,
        connected_at: None,
        connection_id: None,
        last_seen_at: None,
        connection_issue: None,
        provisioning_status: Vec::new(),
        last_failed_attempt: None,
        binary: None,
        supports_native_open: false,
        supports_move_to_trash: false,
        supports_trash: false,
        supports_upload_preconditions: false,
        uid: None,
        is_root: false,
        systemd: None,
        duplicate_id: None,
    }
}

/// Trims optional local fields; nothing is required because the name and home already have
/// defaults. The id is never part of the request: the server creates it on add and copies it
/// on edit.
fn validate_local_request(request: CreateLocalAgentRequest) -> Result<LocalAgentConfig, ApiError> {
    let name = validated_name(request.name)?;
    Ok(LocalAgentConfig {
        id: None,
        name,
        home: optional_text(request.home),
        terminal_env: Default::default(),
    })
}

/// Applies the same normalization to the distinct local update wire type.
fn validate_local_update_request(
    request: UpdateLocalAgentRequest,
) -> Result<LocalAgentConfig, ApiError> {
    validate_local_request(CreateLocalAgentRequest {
        name: request.name,
        home: request.home,
    })
}

/// Normalizes optional text and rejects values that would create unusable TOML entries.
fn validate_request(request: CreateSshAgentRequest) -> Result<SshBackedAgentConfig, ApiError> {
    let target = request.target.trim().to_string();
    if target.is_empty() {
        return Err(ApiError::bad_request("SSH target is required"));
    }
    if request.ssh_port == Some(0) {
        return Err(ApiError::bad_request(
            "SSH port must be between 1 and 65535",
        ));
    }
    let name = validated_name(request.name)?;
    let install_dir = optional_text(request.install_dir);
    if let Some(install_dir) = &install_dir {
        redoor_core::config::validate_install_dir(install_dir).map_err(ApiError::bad_request)?;
    }
    let callback_url = optional_text(request.callback_url);
    if let Some(callback_url) = &callback_url {
        redoor_core::config::validate_callback_url(callback_url).map_err(ApiError::bad_request)?;
    }
    let config = SshBackedAgentConfig {
        id: None,
        target,
        username: optional_text(request.username),
        ssh_port: request.ssh_port,
        name,
        install_dir,
        callback_url,
        log: None,
        password: optional_password(request.password),
        // Never part of a request: only enrollment sets it and edits copy it over.
        managed_ssh_key: false,
        // Edited on its own endpoint; updates copy the stored variables over.
        terminal_env: Default::default(),
    };
    // Without an explicit name the target host becomes the name, so it must pass the rules too.
    validate_device_name(&AgentConfig::SshBacked(config.clone()).effective_name())
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    Ok(config)
}

/// Applies common SSH validation to the distinct update wire type.
fn validate_update_request(
    request: UpdateSshAgentRequest,
) -> Result<SshBackedAgentConfig, ApiError> {
    validate_request(CreateSshAgentRequest {
        target: request.target,
        username: request.username,
        ssh_port: request.ssh_port,
        name: request.name,
        install_dir: request.install_dir,
        callback_url: request.callback_url,
        password: request.password,
        clear_password: request.clear_password,
    })
}

/// Trims an optional name and checks the device name rules, so a name that would break
/// `device:path`, URLs or name-or-id lookups never reaches the config.
fn validated_name(value: Option<String>) -> Result<Option<String>, ApiError> {
    let name = optional_text(value);
    if let Some(name) = &name {
        validate_device_name(name).map_err(|error| ApiError::bad_request(error.to_string()))?;
    }
    Ok(name)
}

/// Resolves keep / replace / clear without forcing the browser to echo the stored secret.
fn apply_password_update(
    incoming: Option<String>,
    clear_password: bool,
    existing: Option<String>,
) -> Option<String> {
    if clear_password {
        None
    } else {
        incoming.or(existing)
    }
}

/// Treats whitespace-only optional form fields as omitted settings.
fn optional_text(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let value = value.trim().to_string();
        (!value.is_empty()).then_some(value)
    })
}

/// Keeps leading or trailing spaces that are part of the password, unlike other form fields.
fn optional_password(value: Option<String>) -> Option<String> {
    value.and_then(|value| (!value.is_empty()).then_some(value))
}
