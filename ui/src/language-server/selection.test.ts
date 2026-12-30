import { expect, test } from "vitest";

import type { LanguageServerCandidate } from "#bindings/LanguageServerCandidate";
import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import { LanguageServerOrigins, MAX_ORIGINS } from "./origins";
import { selectLanguageServer } from "./selection";
import type { LanguageServerTarget } from "./selection";

/** A candidate for a TypeScript project. */
function candidate(root: string): LanguageServerCandidate {
    return {
        config_id: "typescript",
        name: "TypeScript",
        project_root: root,
        executable: `${root}/tsc`,
        version: "7.0.0",
        problem: null,
    };
}

/** A listed server run of a TypeScript project. */
function server(id: string, root: string, live = true): LanguageServerInfo {
    return {
        id,
        config_id: "typescript",
        name: "TypeScript",
        project_root: root,
        command: ["tsc"],
        version: null,
        status: live
            ? { type: "running" }
            : { type: "stopped", reason: "idle", message: "", at: 1 },
        started_at: 0,
        last_used_at: 0,
        attached: false,
        usage: null,
        activity: null,
    };
}

/** A project another file was reached from. */
function origin(projectRoot: string): LanguageServerTarget {
    return {
        agentId: "a",
        configId: "typescript",
        name: "TypeScript",
        projectRoot,
    };
}

/** Session storage without a browser. */
function fakeStorage() {
    const values = new Map<string, string>();

    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
            values.set(key, value);
        },
    };
}

const dependency = "/app/node_modules/lib/index.d.ts";

test("a file reached from a project stays on that project's running server", () => {
    const selected = selectLanguageServer({
        agentId: "a",
        path: "/lib/src/index.ts",
        candidate: candidate("/lib"),
        origin: origin("/app"),
        servers: [server("1", "/app")],
    });

    // Only the server that found the definition knows the file, though it has its own root.
    expect(selected?.server?.id).toBe("1");
    expect(selected?.target.projectRoot).toBe("/app");
    // A working server must not come with an offer to start another one.
    expect(selected?.canSuggest).toBe(false);
});

test("an origin works for files without any project of their own", () => {
    const selected = selectLanguageServer({
        agentId: "a",
        path: "/usr/lib/rustlib/src/core/option.rs",
        candidate: null,
        origin: origin("/app"),
        servers: [server("1", "/app")],
    });

    expect(selected?.server?.id).toBe("1");
});

test("an origin whose server is not running has no effect", () => {
    const selected = selectLanguageServer({
        agentId: "a",
        path: "/lib/src/index.ts",
        candidate: candidate("/lib"),
        origin: origin("/app"),
        servers: [server("1", "/app", false)],
    });

    // The file falls back to its own project, where a server may be offered again.
    expect(selected?.target.projectRoot).toBe("/lib");
    expect(selected?.server).toBeNull();
    expect(selected?.canSuggest).toBe(true);
});

test("a restarted server is used again, because the origin names the project", () => {
    const selected = selectLanguageServer({
        agentId: "a",
        path: dependency,
        candidate: null,
        origin: origin("/app"),
        servers: [server("1", "/app", false), server("2", "/app")],
    });

    expect(selected?.server?.id).toBe("2");
});

test("the user's own file uses its own running server despite an old jump", () => {
    const servers = [server("1", "/app"), server("2", "/lib")];

    const own = selectLanguageServer({
        agentId: "a",
        path: "/lib/src/index.ts",
        candidate: candidate("/lib"),
        origin: origin("/app"),
        servers,
    });

    expect(own?.server?.id).toBe("2");

    const dependencyFile = selectLanguageServer({
        agentId: "a",
        path: "/app/node_modules/lib/src/index.ts",
        candidate: candidate("/lib"),
        origin: origin("/app"),
        servers,
    });

    // For a dependency the project that uses it matters, not the dependency's own server.
    expect(dependencyFile?.server?.id).toBe("1");
});

test.each([
    dependency,
    "/home/u/.cargo/registry/src/index.crates.io-1/serde-1.0.0/src/lib.rs",
    "/home/u/.cargo/git/checkouts/x-1/abc/src/lib.rs",
    "/home/u/.rustup/toolchains/stable/lib/rustlib/src/rust/library/core/src/option.rs",
])("a dependency opened directly gets no suggestion: %s", (path) => {
    const input = {
        agentId: "a",
        path,
        candidate: candidate("/dep"),
        origin: null,
    };

    const idle = selectLanguageServer({ ...input, servers: [] });
    // Reading a dependency must not lead to a server for it, but the menu may start one.
    expect(idle?.canSuggest).toBe(false);
    expect(idle?.candidate).not.toBeNull();

    // One that already runs for its root is simply used.
    expect(
        selectLanguageServer({ ...input, servers: [server("1", "/dep")] })
            ?.server?.id,
    ).toBe("1");
});

test("origins survive a reload through the tab's storage", () => {
    const storage = fakeStorage();
    new LanguageServerOrigins(storage).record(dependency, origin("/app"));

    const reloaded = new LanguageServerOrigins(storage);
    expect(reloaded.get("a", dependency)).toEqual(origin("/app"));
    // The same path on another device is another file.
    expect(reloaded.get("b", dependency)).toBeNull();
});

test("only the newest origins are kept, and unreadable storage is ignored", () => {
    const storage = fakeStorage();
    const origins = new LanguageServerOrigins(storage);

    for (let index = 0; index <= MAX_ORIGINS; index += 1) {
        origins.record(`/file-${String(index)}`, origin("/app"));
    }

    // The bound keeps a long session from filling the storage.
    expect(origins.get("a", "/file-0")).toBeNull();
    expect(origins.get("a", `/file-${String(MAX_ORIGINS)}`)).not.toBeNull();

    storage.setItem("redoor:language-server-origins", "{broken");
    expect(new LanguageServerOrigins(storage).get("a", "/file-1")).toBeNull();
});
