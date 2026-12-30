import * as React from "react";
import { getRouteApi } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { atom, useStore } from "jotai";
import type { createStore } from "jotai";
import { z } from "zod";
import type { ApiClient } from "#ui/api/api-client.ts";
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

/** Serializes writes so rapid updates converge on the last visible cache value. */
function persistLatestUserState(writer: UserStateWriter) {
    persistPending += 1;

    const run = persistChain.then(async () => {
        const state =
            writer.queryClient.getQueryData<UserState>(queryKeys.userState()) ??
            defaultUserState;

        try {
            await writer.api.updateUserState({ state });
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
        queryFn: async () => {
            const response = await api.getUserState();
            const parsed = userStateSchema.safeParse(response.state);

            if (!parsed.success) {
                return defaultUserState;
            }

            return parsed.data;
        },
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: () =>
            isUserStatePersistPending() ? false : "always",
    });
}

function nextUserState(
    current: UserState,
    update: UserState | UserStateUpdater,
) {
    if (update instanceof Function) {
        return update(current);
    }

    return update;
}

/**
 * Paints a change at once and writes it in the background. Code outside React, such as the
 * editor workspace recording caret lines, updates the settings through this too, so its
 * writes are serialized with the ones made from components.
 */
export function updateUserState(
    writer: UserStateWriter,
    update: UserState | UserStateUpdater,
) {
    const current =
        writer.queryClient.getQueryData<UserState>(queryKeys.userState()) ??
        defaultUserState;

    const next = nextUserState(current, update);

    if (next === current) {
        return;
    }

    writer.queryClient.setQueryData(queryKeys.userState(), next);
    persistLatestUserState(writer);
}

/**
 * Mirrors useState so toggles paint immediately while the server write stays in the background.
 */
export function useUserState(): [
    UserState,
    (update: UserState | UserStateUpdater) => void,
] {
    const { api } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const store = useStore();
    const { data } = useQuery(userStateQueryOptions(api));
    const userState = data ?? defaultUserState;

    const setUserState = React.useCallback(
        (update: UserState | UserStateUpdater) =>
            updateUserState({ api, queryClient, store }, update),
        [api, queryClient, store],
    );

    return [userState, setUserState];
}
