import { expect, test } from "vitest";
import {
    deleteLanguageServerConfig,
    effectiveLanguageServerConfigs,
    isBuiltinInEffect,
    isScopeTaken,
    resolveLanguageServerConfig,
    resolveServerConfig,
    setLanguageServerConfig,
} from "#ui/features/language-server/config/config-scopes.ts";
import {
    PREMADE_LANGUAGE_SERVERS,
    premadeLanguageServer,
} from "#ui/state/language-server-schema.ts";
import { userStateSchema } from "#ui/state/user-state.ts";

test("language server configs resolve by pure path-prefix precedence and migrate legacy entries", () => {
    // Documents from before language servers must load.
    expect(userStateSchema.parse({}).languageServers).toEqual([]);
    // Null is a choice of its own (never), so only a missing or unusable limit is replaced.
    expect(
        userStateSchema.parse({
            languageServerIdleMinutes: null,
            languageServerDetachedMinutes: 0,
        }),
    ).toMatchObject({
        languageServerIdleMinutes: null,
        languageServerDetachedMinutes: 10,
    });

    // Legacy entries are migrated to path-prefix scoped generic configs.
    const migrated = userStateSchema.parse({
        languageServers: [
            {
                agentId: "a",
                configRoot: "/app/",
                kind: "typescript",
                suggest: false,
                command: null,
                env: { FOO: "bar" },
                settings: { a: 1 },
            },
            // Malformed entries are skipped individually instead of dropping the whole list.
            { invalid: true },
        ],
    }).languageServers;

    expect(migrated).toHaveLength(1);
    expect(migrated[0]).toMatchObject({
        id: "typescript",
        name: "TypeScript",
        agentId: "a",
        path: "/app",
        command: ["./node_modules/.bin/tsc", "--lsp", "--stdio"],
        suggest: false,
        env: { FOO: "bar" },
        settings: { a: 1 },
    });

    const ts = premadeLanguageServer("typescript");

    if (ts === null) {
        throw new Error("missing premade typescript config");
    }
    const accountOverride = {
        ...ts,
        agentId: null,
        path: null,
        env: { LEVEL: "account" },
    };
    const deviceOverride = {
        ...ts,
        agentId: "dev1",
        path: null,
        env: { LEVEL: "device" },
    };
    const subtreeOverride = {
        ...ts,
        agentId: "dev1",
        path: "/home/code/worktrees",
        env: { LEVEL: "subtree" },
    };
    const projectOverride = {
        ...ts,
        agentId: "dev1",
        path: "/home/code/worktrees/feat-a",
        env: { LEVEL: "project" },
    };

    const configs = [
        accountOverride,
        deviceOverride,
        subtreeOverride,
        projectOverride,
    ];

    // Deepest path prefix wins on that device.
    expect(
        resolveLanguageServerConfig(configs, {
            agentId: "dev1",
            path: "/home/code/worktrees/feat-a/src/index.ts",
            id: "typescript",
        }).effective?.env,
    ).toEqual({ LEVEL: "project" });

    // Sibling worktree inherits the parent subtree config.
    expect(
        resolveLanguageServerConfig(configs, {
            agentId: "dev1",
            path: "/home/code/worktrees/feat-b/src/index.ts",
            id: "typescript",
        }).effective?.env,
    ).toEqual({ LEVEL: "subtree" });

    // Strict directory boundary: /home/code/worktrees-other does not match /home/code/worktrees.
    expect(
        resolveLanguageServerConfig(configs, {
            agentId: "dev1",
            path: "/home/code/worktrees-other/src/index.ts",
            id: "typescript",
        }).effective?.env,
    ).toEqual({ LEVEL: "device" });

    // Another device falls back to account-wide.
    expect(
        resolveLanguageServerConfig(configs, {
            agentId: "dev2",
            path: "/home/code/worktrees/feat-a/src/index.ts",
            id: "typescript",
        }).effective?.env,
    ).toEqual({ LEVEL: "account" });

    // Custom servers appear alongside premade defaults in effective configs.
    const zls = {
        id: "zls",
        name: "zls",
        agentId: null,
        path: null,
        command: ["zls"],
        languages: { zig: "zig" },
        rootMarkers: ["build.zig"],
        settingsSections: ["zls"],
        watchFiles: false,
        suggest: true,
        env: {},
        settings: null,
    };
    const effective = effectiveLanguageServerConfigs([zls], "dev1", "/repo");
    expect(effective.map((c) => c.id)).toEqual([
        "zls",
        ...PREMADE_LANGUAGE_SERVERS.map((c) => c.id),
    ]);

    // Saving an account-wide premade config back to its default deletes the saved entry.
    const saved = setLanguageServerConfig([], accountOverride);
    expect(saved).toHaveLength(1);
    expect(setLanguageServerConfig(saved, ts)).toEqual([]);

    // Deleting a scoped entry removes only that slot.
    expect(
        deleteLanguageServerConfig(configs, {
            id: "typescript",
            agentId: "dev1",
            path: "/home/code/worktrees/feat-a",
        }),
    ).toHaveLength(3);
});

test("a run finds the config it was started with, also one limited to a part of the project", () => {
    const rust = premadeLanguageServer("rust_analyzer");

    if (rust === null) {
        throw new Error("missing premade rust-analyzer config");
    }

    const at = (path: string) => ({ ...rust, agentId: "dev1", path });

    const scopeOf = (
        configs: Parameters<typeof resolveServerConfig>[0],
        configPath: string | null,
    ) =>
        resolveServerConfig(configs, "dev1", {
            config_id: "rust_analyzer",
            config_path: configPath,
            project_root: "/ws",
        }).saved?.path ?? null;

    // A restart by the project root alone would silently use the built-in default instead.
    expect(scopeOf([at("/ws/crates/x")], "/ws/crates/x")).toBe("/ws/crates/x");
    expect(scopeOf([at("/ws/crates/x")], null)).toBeNull();
    // A config added for the project after the start is the one that applies now.
    expect(scopeOf([at("/"), at("/ws")], "/")).toBe("/ws");
});

test("a config cannot take the scope of another one", () => {
    const rust = premadeLanguageServer("rust_analyzer");

    if (rust === null) {
        throw new Error("missing premade rust-analyzer config");
    }

    const device = { ...rust, agentId: "dev1" };
    const directory = { ...device, path: "/ws" };
    const configs = [device, directory];

    // Its settings would be gone although the user edited something else.
    expect(isScopeTaken(configs, device, directory)).toBe(true);
    expect(isScopeTaken(configs, { ...device, path: "/ws/" }, null)).toBe(true);
    // Saving an entry in its own place is what editing is.
    expect(isScopeTaken(configs, directory, directory)).toBe(false);
    expect(isScopeTaken(configs, { ...device, agentId: "dev2" }, device)).toBe(
        false,
    );
});

test("a built-in default is only worth saving where an override applies", () => {
    const rust = premadeLanguageServer("rust_analyzer");

    if (rust === null) {
        throw new Error("missing premade rust-analyzer config");
    }

    const inDirectory = { ...rust, agentId: "dev1", path: "/ws" };
    expect(isBuiltinInEffect([], inDirectory)).toBe(true);

    const override = { ...rust, agentId: "dev1", env: { A: "1" } };
    // Without an entry the device's override would stay in effect in the directory.
    expect(isBuiltinInEffect([override], inDirectory)).toBe(false);
    // One of another device has nothing to do with it.
    expect(
        isBuiltinInEffect([{ ...override, agentId: "dev2" }], inDirectory),
    ).toBe(true);
    expect(isBuiltinInEffect([], { ...inDirectory, env: { A: "1" } })).toBe(
        false,
    );
});

test("groups are kept, and saved premade servers from before groups get theirs", () => {
    const ts = premadeLanguageServer("typescript");

    if (ts === null) {
        throw new Error("missing premade typescript config");
    }

    const { group, ...ungrouped } = { ...ts, env: { A: "1" } };
    expect(group).toBe("typescript");

    const groupOf = (entry: unknown) =>
        userStateSchema.parse({ languageServers: [entry] }).languageServers[0]
            ?.group ?? null;

    // Without its group a customized premade would run beside its alternatives.
    expect(groupOf(ungrouped)).toBe("typescript");
    // Clearing the field on purpose makes it a companion, which must survive a reload.
    expect(groupOf({ ...ungrouped, group: null })).toBeNull();
    // A server redoor knows nothing about runs beside any other.
    expect(groupOf({ ...ungrouped, id: "custom" })).toBeNull();

    // A changed group is a change worth saving, unlike one that equals the default.
    const regrouped = { ...ts, group: null };
    expect(setLanguageServerConfig([], regrouped)).toHaveLength(1);
    expect(setLanguageServerConfig([regrouped], ts)).toEqual([]);
});
