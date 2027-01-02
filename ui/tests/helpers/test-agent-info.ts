import type { AgentInfoResponse } from "#bindings";

/** Builds a complete inventory entry so tests only spell out the fields they vary. */
export function agentInfo(
    id: string,
    overrides: Partial<AgentInfoResponse> = {},
): AgentInfoResponse {
    return {
        id,
        name: id,
        cwd: "/home",
        managed: false,
        built_in: false,
        configuration_editable: false,
        ssh_target: null,
        status: "connected",
        connected_at: 1,
        connection_id: `${id}-socket-1`,
        last_seen_at: null,
        connection_issue: null,
        provisioning_status: [],
        last_failed_attempt: null,
        binary: null,
        supports_native_open: false,
        supports_move_to_trash: false,
        supports_trash: false,
        supports_upload_preconditions: false,
        uid: 1000,
        is_root: false,
        systemd: null,
        duplicate_id: null,
        ...overrides,
    };
}
