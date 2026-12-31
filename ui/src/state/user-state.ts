import * as React from "react";
import { getRouteApi } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { atom, useStore } from "jotai";
import type { createStore } from "jotai";
import { z } from "zod";
import type { ApiClient } from "#ui/api/api-client.ts";
import { ApiError } from "#ui/api/api-transport.ts";
import { editorPositionSchema } from "#ui/utils/editor-position.ts";
import { queryKeys } from "#ui/api/query-cache.ts";
import { getErrorMessage } from "#ui/utils/error.ts";
import { languageServerListSchema } from "./language-server-schema.ts";

const rootRouteApi = getRouteApi("__root__");

/** One remembered path so the agent list can restore a specific file or directory. */
export const bookmarkSchema = z.object({
    agentId: z.string(),
    path: z.string(),
    name: z.string(),
    entryType: z.enum(["file", "directory"]),
});

export type Bookmark = z.infer<typeof bookmarkSchema>;

/**
 * A place to go to and center the next time an open file is shown, set when the file is
 * opened from a diff or search result without going to it. `id` tells a new request apart
 * from one already applied: the file's buffer remembers the applied id, so the line is
 * shown once, on whichever computer shows the file first, and never again after that.
 */
export const openFileRevealSchema = editorPositionSchema.extend({
    id: z.string(),
});

export type OpenFileReveal = z.infer<typeof openFileRevealSchema>;

/**
 * One open editor file, listed in the left menu so it can be reopened without browsing. Its
 * buffer (unsaved text, caret, undo history) is kept on the server while it stays open.
 */
export const openFileSchema = z.object({
    agentId: z.string(),
    path: z.string(),
    name: z.string(),
    agentName: z.string(),
    /**
     * The caret line, so the menu can show where the file was left without loading its
     * buffer, which may be megabytes. It follows the buffer's writes and a line request.
     */
    line: z.number().int().min(1).optional().catch(undefined),
    // A malformed request only loses the line, never the open file itself.
    reveal: openFileRevealSchema.optional().catch(undefined),
    /**
     * When the file was last opened, shown, left or edited, in epoch milliseconds, so files
     * the user has stopped working on can be closed automatically. Files opened before this
     * was recorded have none until the auto-close sweep stamps them.
     */
    touchedAt: z.number().optional().catch(undefined),
    /**
     * Whether the file's buffer had unsaved edits when it was last written, so the open files
     * list can mark it without loading a buffer this page has not shown, and so the mark
     * follows the user to another computer. A buffer loaded in the page reports its own state.
     */
    dirty: z.boolean().optional().catch(undefined),
    /**
     * Whether the file was opened automatically by viewing it, rather than explicitly kept
     * open by editing, double-clicking, or opening in the background. Preview entries are
     * dimmed in the list and capped so browsing files does not crowd out pinned ones.
     */
    preview: z.boolean().optional().catch(undefined),
});

export type OpenFile = z.infer<typeof openFileSchema>;

/**
 * Terminal tab order and the active tab, by server session id, so a reload restores the
 * tabs as the user arranged them. Ids of sessions that no longer exist are ignored.
 */
export const terminalTabsSchema = z.object({
    order: z.array(z.string()).catch([]),
    active: z.string().nullable().catch(null),
});

export type TerminalTabs = z.infer<typeof terminalTabsSchema>;

/**
 * What a file's preview may do beyond showing its own text. Both are off by default because
 * they let the file reach the network: images can tell a remote server when and from where
 * the file was opened, and scripts can send out whatever the page holds.
 */
export const previewApprovalKindSchema = z.enum(["images", "scripts"]);

export type PreviewApprovalKind = z.infer<typeof previewApprovalKindSchema>;

/**
 * One file the user let load images or run scripts in its preview. It is kept in the user
 * state, so the choice follows the user to other computers instead of being asked again.
 */
export const previewApprovalSchema = z.object({
    agentId: z.string(),
    path: z.string(),
    kind: previewApprovalKindSchema,
    /** Epoch milliseconds, so the approval can lapse after `PREVIEW_APPROVAL_TTL_MS`. */
    approvedAt: z.number(),
});

export type PreviewApproval = z.infer<typeof previewApprovalSchema>;

/** A recorded key chord; see `KeyChord` for what the fields mean. */
const keyChordSchema = z.object({
    key: z.string().min(1),
    mod: z.boolean().optional(),
    alt: z.boolean().optional(),
    shift: z.boolean().optional(),
});

/**
 * The shortcuts the user changed, by command id. Commands left at their defaults are absent,
 * so they follow later changes of the defaults; an empty list turns a command's keys off. A
 * malformed entry falls back to the defaults without losing the others.
 */
const keybindingsSchema = z.record(
    z.string(),
    z.array(keyChordSchema).optional().catch(undefined),
);

export type KeybindingOverrides = z.infer<typeof keybindingsSchema>;

/** Shortest auto-close delay, so a file is never closed while the user steps away briefly. */
export const MIN_AUTO_CLOSE_HOURS = 1;

/** Longest auto-close delay; anyone wanting more can turn auto-close off instead. */
export const MAX_AUTO_CLOSE_HOURS = 24 * 365;

/** A language server limit: whole minutes within what the agent accepts, or null for none. */
const languageServerMinutesSchema = z
    .number()
    .int()
    .min(1)
    .max(365 * 24 * 60)
    .nullable();

/** Known UI preferences; extra server keys are ignored until they have a schema. */
export const userStateSchema = z.object({
    showHiddenFiles: z.boolean().catch(true),
    theme: z.enum(["system", "dark", "light"]).catch("system"),
    bookmarks: z.array(bookmarkSchema).catch([]),
    openFiles: z.array(openFileSchema).catch([]),
    vimMode: z.boolean().catch(false),
    vimConfig: z.string().catch(""),
    autoCloseOpenFiles: z.boolean().catch(true),
    autoCloseOpenFilesAfterHours: z
        .number()
        .int()
        .min(MIN_AUTO_CLOSE_HOURS)
        .max(MAX_AUTO_CLOSE_HOURS)
        .catch(24),
    /** Minutes an unused language server is kept, or null to never stop it for that. */
    languageServerIdleMinutes: languageServerMinutesSchema.catch(60),
    /** Minutes a language server is kept without an editor window, or null for forever. */
    languageServerDetachedMinutes: languageServerMinutesSchema.catch(10),
    wrapEditorLines: z.boolean().catch(false),
    /**
     * Whether diffs start with an edited line as one row marking the changed words, instead
     * of separate removed and added rows. Each diff card can still switch its own file.
     */
    inlineDiffChanges: z.boolean().catch(false),
    recursiveSearchTimeoutSeconds: z.number().int().min(1).max(60).catch(5),
    recursiveSearchIncludeHidden: z.boolean().catch(false),
    recursiveSearchRespectGitignore: z.boolean().catch(true),
    deviceOrder: z.array(z.string()).catch([]),
    showOnlyConnectedDevices: z.boolean().catch(false),
    terminalTabs: terminalTabsSchema.catch({ order: [], active: null }),
    previewApprovals: z.array(previewApprovalSchema).catch([]),
    languageServers: languageServerListSchema,
    keybindings: keybindingsSchema.catch({}),
});

export type UserState = z.infer<typeof userStateSchema>;

/**
 * Derived from the schema's `.catch()` fallbacks, so a default can only be declared in one place
 * and a new preference cannot be forgotten here.
 */
export const defaultUserState: UserState = userStateSchema.parse({});

type UserStateUpdater = (prev: UserState) => UserState;

/**
 * What a settings write needs: the API to send it, the query cache it reads the latest value
 * from, and the jotai store to report a failure in. Writes also run outside React, so they
 * cannot reach these through hooks.
 */
type UserStateWriter = {
    api: ApiClient;
    queryClient: QueryClient;
    store: ReturnType<typeof createStore>;
};

/** What this page knows about the stored settings besides the cached value itself. */
type UserStateSync = {
    /**
     * Revision of the stored document the cached value was made from. The server refuses an
     * update made from an older one. Undefined until the settings were read once.
     */
    revision: string | undefined;
    /** Changes that are not saved yet, to make them again on what another window saved. */
    unsaved: UserStateUpdater[];
    /** Counts changes and saves, so a slow read can tell that its answer is outdated. */
    changes: number;
};

/** Belongs to the cached value, so it lives and goes with the cache. */
const syncs = new WeakMap<QueryClient, UserStateSync>();

function syncOf(queryClient: QueryClient): UserStateSync {
    const sync = syncs.get(queryClient) ?? {
        revision: undefined,
        unsaved: [],
        changes: 0,
    };

    syncs.set(queryClient, sync);

    return sync;
}

/**
 * How often one save starts over because other windows saved first. Each time some other
 * window made progress, so more than a few in a row means that something else is wrong.
 */
const MAX_SAVE_ATTEMPTS = 5;

let persistPending = 0;

let persistChain: Promise<void> = Promise.resolve();

/**
 * The last failed settings write, so the shell can show a non-blocking toast. Writes run
 * outside React, which is why the writers are handed the application's jotai store.
 */
export const userStatePersistErrorAtom = atom<string | null>(null);

/** Lets window-focus refetch wait until an in-flight write has reached disk. */
export function isUserStatePersistPending() {
    return persistPending > 0;
}

/**
 * Resolves once every queued settings write has finished, including writes queued while
 * waiting, so a fresh read afterwards cannot replace a change that has not been saved yet.
 */
export async function waitForUserStatePersist() {
    while (persistPending > 0) {
        await persistChain;
    }
}

function persistErrorMessage(cause: unknown) {
    return getErrorMessage(cause, "Could not save settings");
}

/** Reads a stored document; one that cannot be used at all counts as an empty one. */
function parseUserState(state: unknown): UserState {
    const parsed = userStateSchema.safeParse(state);

    return parsed.success ? parsed.data : defaultUserState;
}

/** Makes the changes that are not saved yet on top of the stored settings. */
function withUnsaved(stored: UserState, sync: UserStateSync): UserState {
    return sync.unsaved.reduce((state, update) => update(state), stored);
}

/**
 * Saves the cached settings. A write replaces the whole document, so when another window saved
 * something first, this window's changes are made again on that instead of undoing it.
 */
async function saveUserState(writer: UserStateWriter) {
    const { api, queryClient } = writer;
    const sync = syncOf(queryClient);

    for (let attempt = 1; ; attempt += 1) {
        const count = sync.unsaved.length;

        // An earlier write already carried these changes.
        if (count === 0) {
            return;
        }

        const state =
            queryClient.getQueryData<UserState>(queryKeys.userState()) ??
            defaultUserState;

        try {
            const saved = await api.updateUserState({
                state,
                revision: sync.revision,
            });

            sync.revision = saved.revision;
            sync.unsaved.splice(0, count);
            sync.changes += 1;

            return;
        } catch (error) {
            const isOutdated =
                error instanceof ApiError &&
                error.code === "user_state_changed";

            if (!isOutdated || attempt === MAX_SAVE_ATTEMPTS) {
                throw error;
            }
        }

        const stored = await api.getUserState();
        sync.revision = stored.revision;
        sync.changes += 1;
        queryClient.setQueryData(
            queryKeys.userState(),
            withUnsaved(parseUserState(stored.state), sync),
        );
    }
}

/** Serializes writes so rapid updates converge on the last visible cache value. */
function persistLatestUserState(writer: UserStateWriter) {
    persistPending += 1;

    const run = persistChain.then(async () => {
        try {
            await saveUserState(writer);
            writer.store.set(userStatePersistErrorAtom, null);
        } catch (cause) {
            writer.store.set(
                userStatePersistErrorAtom,
                persistErrorMessage(cause),
            );
        }
    });

    persistChain = run.catch(() => undefined);
    void run.finally(() => {
        persistPending -= 1;
    });
}

/** Shares validated preferences between the root loader and interactive updates. */
export function userStateQueryOptions(api: ApiClient) {
    return queryOptions({
        queryKey: queryKeys.userState(),
        queryFn: async ({ client }) => {
            const sync = syncOf(client);
            const { changes } = sync;
            const response = await api.getUserState();

            const cached = client.getQueryData<UserState>(
                queryKeys.userState(),
            );

            // The answer may be from before a change made or saved meanwhile, and showing it
            // would take that change back.
            if (
                cached !== undefined &&
                (sync.changes !== changes || isUserStatePersistPending())
            ) {
                return cached;
            }

            sync.revision = response.revision;

            return withUnsaved(parseUserState(response.state), sync);
        },
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: () =>
            isUserStatePersistPending() ? false : "always",
    });
}

/**
 * Paints a change at once and writes it in the background. Code outside React, such as the
 * editor workspace recording caret lines, updates the settings through this too, so its
 * writes are serialized with the ones made from components. `update` may run again on newer
 * settings when another window saved something meanwhile, so it must set what the user chose
 * instead of toggling what it finds.
 */
export function updateUserState(
    writer: UserStateWriter,
    update: UserStateUpdater,
) {
    const current =
        writer.queryClient.getQueryData<UserState>(queryKeys.userState()) ??
        defaultUserState;

    const next = update(current);

    if (next === current) {
        return;
    }

    const sync = syncOf(writer.queryClient);
    sync.unsaved.push(update);
    sync.changes += 1;
    writer.queryClient.setQueryData(queryKeys.userState(), next);
    persistLatestUserState(writer);
}

/**
 * Mirrors useState so toggles paint immediately while the server write stays in the background.
 */
export function useUserState(): [
    UserState,
    (update: UserStateUpdater) => void,
] {
    const { api } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const store = useStore();
    const { data } = useQuery(userStateQueryOptions(api));
    const userState = data ?? defaultUserState;

    const setUserState = React.useCallback(
        (update: UserStateUpdater) =>
            updateUserState({ api, queryClient, store }, update),
        [api, queryClient, store],
    );

    return [userState, setUserState];
}
