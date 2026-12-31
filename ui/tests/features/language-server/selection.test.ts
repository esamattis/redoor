import { expect, test } from "vitest";

import type { DiscoverLanguageServerResponse } from "#bindings/DiscoverLanguageServerResponse";
import type { LanguageServerCandidate } from "#bindings/LanguageServerCandidate";
import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import {
    LanguageServerOrigins,
    MAX_ORIGINS,
} from "#ui/features/language-server/origins.ts";
import { selectLanguageServers } from "#ui/features/language-server/selection.ts";
import type { LanguageServerTarget } from "#ui/features/language-server/selection.ts";

/** A candidate for a TypeScript project. */
function candidate(root: string): LanguageServerCandidate {
    return {
        config_id: "typescript",
        name: "TypeScript",
        group: "typescript",
        project_root: root,
        executable: `${root}/tsc`,
        version: "7.0.0",
        problem: null,
    };
}

/** An answer of discovery without alternatives. */
function discovered(
    ...candidates: LanguageServerCandidate[]
): DiscoverLanguageServerResponse {
    return { candidates, alternatives: [] };
}

/** A listed server run of a TypeScript project. */
function server(id: string, root: string, live = true): LanguageServerInfo {
    return {
        id,
        config_id: "typescript",
        name: "TypeScript",
        config_path: null,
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
        timeouts: { idle_minutes: 60, detached_minutes: 10 },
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
    const [selected] = selectLanguageServers({
        agentId: "a",
        path: "/lib/src/index.ts",
        discovered: discovered(candidate("/lib")),
        origin: origin("/app"),
        originGroup: "typescript",
        servers: [server("1", "/app")],
    });

    // Only the server that found the definition knows the file, though it has its own root.
    expect(selected?.server?.id).toBe("1");
    expect(selected?.target.projectRoot).toBe("/app");
    // A working server must not come with an offer to start another one.
    expect(selected?.canSuggest).toBe(false);
});

test("an origin works for files without any project of their own", () => {
    const [selected] = selectLanguageServers({
        agentId: "a",
        path: "/usr/lib/rustlib/src/core/option.rs",
        discovered: discovered(),
        origin: origin("/app"),
        originGroup: "typescript",
        servers: [server("1", "/app")],
    });

    expect(selected?.server?.id).toBe("1");
});

test("an origin whose server is not running has no effect", () => {
    const [selected] = selectLanguageServers({
        agentId: "a",
        path: "/lib/src/index.ts",
        discovered: discovered(candidate("/lib")),
        origin: origin("/app"),
        originGroup: "typescript",
        servers: [server("1", "/app", false)],
    });

    // The file falls back to its own project, where a server may be offered again.
    expect(selected?.target.projectRoot).toBe("/lib");
    expect(selected?.server).toBeNull();
    expect(selected?.canSuggest).toBe(true);
});

test("a restarted server is used again, because the origin names the project", () => {
    const [selected] = selectLanguageServers({
        agentId: "a",
        path: dependency,
        discovered: discovered(),
        origin: origin("/app"),
        originGroup: "typescript",
        servers: [server("1", "/app", false), server("2", "/app")],
    });

    expect(selected?.server?.id).toBe("2");
});

test("the user's own file uses its own running server despite an old jump", () => {
    const servers = [server("1", "/app"), server("2", "/lib")];

    const [own] = selectLanguageServers({
        agentId: "a",
        path: "/lib/src/index.ts",
        discovered: discovered(candidate("/lib")),
        origin: origin("/app"),
        originGroup: "typescript",
        servers,
    });

    expect(own?.server?.id).toBe("2");

    const [dependencyFile] = selectLanguageServers({
        agentId: "a",
        path: "/app/node_modules/lib/src/index.ts",
        discovered: discovered(candidate("/lib")),
        origin: origin("/app"),
        originGroup: "typescript",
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
        discovered: discovered(candidate("/dep")),
        origin: null,
        originGroup: "typescript",
    };

    const [idle] = selectLanguageServers({ ...input, servers: [] });
    // Reading a dependency must not lead to a server for it, but the menu may start one.
    expect(idle?.canSuggest).toBe(false);
    expect(idle?.candidate).not.toBeNull();

    // One that already runs for its root is simply used.
    expect(
        selectLanguageServers({ ...input, servers: [server("1", "/dep")] })[0]
            ?.server?.id,
    ).toBe("1");
});

/** A candidate of any kind in the project at `/app`. */
function member(id: string, group: string | null): LanguageServerCandidate {
    return { ...candidate("/app"), config_id: id, name: id, group };
}

/** A run of `member` with the same id. */
function memberRun(run: string, id: string, live = true): LanguageServerInfo {
    return { ...server(run, "/app", live), config_id: id, name: id };
}

/** What is selected for a file of the user's own, by config id with the run it uses. */
function selectMembers(
    found: DiscoverLanguageServerResponse,
    servers: LanguageServerInfo[],
    from: LanguageServerTarget | null = null,
) {
    return selectLanguageServers({
        agentId: "a",
        path: "/app/main.py",
        discovered: found,
        origin: from,
        originGroup: from === null ? null : "python",
        servers,
    }).map((selection) => ({
        id: selection.target.configId,
        run: selection.server?.id ?? null,
        alternatives: selection.alternatives.map((other) => other.config_id),
        canSuggest: selection.canSuggest,
    }));
}

const grouped: DiscoverLanguageServerResponse = {
    candidates: [member("first", "python"), member("linter", null)],
    alternatives: [member("second", "python"), member("third", "python")],
};

test("a group gives one server, and companions are used beside it", () => {
    expect(selectMembers(grouped, [])).toEqual([
        {
            id: "first",
            run: null,
            alternatives: ["second", "third"],
            canSuggest: true,
        },
        // Another job for the same file, so it is offered as well and replaces nothing.
        { id: "linter", run: null, alternatives: [], canSuggest: true },
    ]);
});

test("the alternative a user switched to stays selected", () => {
    const running = selectMembers(grouped, [
        memberRun("1", "first", false),
        memberRun("2", "second"),
        memberRun("3", "linter"),
    ]);

    // Going back to the preferred one would undo the switch or run two of the group.
    expect(running.map(({ id, run }) => [id, run])).toEqual([
        ["second", "2"],
        ["linter", "3"],
    ]);
    expect(running[0]?.alternatives).toEqual(["first", "third"]);

    const stopped = selectMembers(grouped, [
        memberRun("1", "first", false),
        memberRun("2", "third", false),
        memberRun("3", "second", false),
    ]);

    // The editor has to explain the end of the run that was used last.
    expect(stopped[0]).toMatchObject({ id: "second", run: "3" });
});

test("an origin only takes the place of the server that does the same job", () => {
    const lib = { ...origin("/lib"), configId: "third", name: "third" };
    const libRun = { ...memberRun("9", "third"), project_root: "/lib" };

    const jumped = selectMembers(
        grouped,
        [libRun, memberRun("1", "linter")],
        lib,
    );

    // The linter neither stops the origin from being used nor goes away because of it.
    expect(jumped.map(({ id, run }) => [id, run])).toEqual([
        ["third", "9"],
        ["linter", "1"],
    ]);
    expect(jumped[0]?.canSuggest).toBe(false);

    const own = selectMembers(grouped, [libRun, memberRun("1", "first")], lib);
    // The project's own server of that group is running, so an old jump has no effect.
    expect(own[0]).toMatchObject({ id: "first", run: "1" });
});

test("an origin that matches nothing here is kept beside companions, not beside its group", () => {
    const lib = { ...origin("/lib"), configId: "elsewhere", name: "elsewhere" };
    const libRun = { ...memberRun("9", "elsewhere"), project_root: "/lib" };
    const linter: DiscoverLanguageServerResponse = {
        candidates: [member("linter", null)],
        alternatives: [],
    };

    // A running linter does another job, so it must not cost the file its type checker.
    expect(
        selectMembers(linter, [libRun, memberRun("1", "linter")], lib).map(
            ({ id }) => id,
        ),
    ).toEqual(["elsewhere", "linter"]);
    // A running server of the origin's group does the same job; both would exclude each other.
    expect(
        selectMembers(grouped, [libRun, memberRun("1", "first")], lib).map(
            ({ id }) => id,
        ),
    ).toEqual(["first", "linter"]);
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
