import type {
    ManagedLocalAgentConfigurationResponse,
    ManagedSshAgentConfigurationResponse,
} from "#bindings";

/** Distinguishes the two TOML-backed agent kinds the shared form can persist. */
export type ManagedAgentKind = "local" | "ssh";

/** Carries the kind-specific GET payload so edit can populate the matching field set. */
export type ManagedAgentFormConfiguration =
    | { kind: "ssh"; value: ManagedSshAgentConfigurationResponse }
    | { kind: "local"; value: ManagedLocalAgentConfigurationResponse };
