import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { Provider, createStore } from "jotai";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Import the generated route tree
import { routeTree } from "./routeTree.gen.ts";

import "./styles.css";
import { ApiClient } from "#ui/api/api-client.ts";
import { RouteError } from "#ui/components/route-error.tsx";
import {
    ShortcutRegistry,
    ShortcutRegistryContext,
} from "#ui/utils/shortcuts.ts";
import { TerminalSessions } from "#ui/features/terminal/terminal-sessions.ts";
import { findCachedAgent } from "#ui/features/agents/agent-queries.ts";
import { invalidateAllAgentData } from "#ui/api/query-cache.ts";
import { UploadQueue } from "#ui/features/transfers/uploads/upload-queue.ts";
import { formatEditorPosition } from "#ui/utils/editor-position.ts";
import { saveFilesInBackground } from "#ui/features/editor/open-files/save-in-background.ts";
import { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import { invalidateLanguageServers } from "#ui/features/language-server/queries.ts";
import { LanguageServerOrigins } from "#ui/features/language-server/origins.ts";
import { LanguageServers } from "#ui/features/language-server/language-servers.ts";
import { browserRoute } from "#ui/state/browser-route.ts";
import { historyEntryKey } from "#ui/state/history-entry-state.ts";
import { ReferenceSearches } from "#ui/features/language-server/references/reference-searches.ts";
import { VaultSession } from "#ui/features/vault/vault-session.ts";
import { MermaidRenderer } from "#ui/features/preview/mermaid-renderer.ts";
import {
    getOpenFileKey,
    setOpenFileLine,
} from "#ui/features/editor/open-files/open-file-list.ts";
import { updateUserState } from "#ui/state/user-state.ts";
import { installQuitBlockers } from "#ui/shell/quit-blockers.ts";

// The API lives on the same origin as the page: the redoor binary
// embeds the UI alongside the API on a single port, and during local
// `vite dev` the Vite proxy in `vite.config.ts` forwards `/api` and
// `/ws` to the redoor server. Either way, using the page's origin
// keeps the client configuration trivial.
export const api = new ApiClient(window.location.origin);

export const queryClient = new QueryClient();

/** Session key of the last reload for a chunk that failed to load. */
const PRELOAD_RELOAD_KEY = "redoor:preload-error-reload";

// A chunk of this page's build is gone once the server was updated, so loading it fails
// until the page loads the new build. Reloading at most once a minute keeps a chunk that is
// missing for another reason from reloading the page forever.
window.addEventListener("vite:preloadError", (event) => {
    const lastReload = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY) ?? 0);

    if (Date.now() - lastReload < 60_000) return;

    event.preventDefault();
    sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(Date.now()));
    window.location.reload();
});

// The store is created here, rather than by the Provider, so the terminal owner can read the
// drawer atoms and reveal the drawer without going through a component.
const store = createStore();

// Terminal tabs are a page-lifetime resource that views the server's terminal sessions: the
// tabs outlive routes and the drawer, and the shells outlive the page, so a reload restores
// them from the server.
const terminals = new TerminalSessions({ queryClient, store, api });

// Uploads outlive the page being browsed, so the queue lives with the application and only
// the views that enqueue into it or show it subscribe.
const uploads = new UploadQueue({
    queryClient,
    resolveAgent: (agentId) => findCachedAgent(queryClient, api, agentId),
    // Declared below; only called once an encrypted upload starts.
    resolveVault: () =>
        vault.requestUnlock("Uploading encrypted files needs the vault key"),
    onSettled: () => {
        void invalidateAllAgentData(queryClient);
    },
    unloadTarget: window,
});

// Open files keep their editor buffers (caret, scroll, undo history, unsaved text) while the
// user moves between pages, and one CodeMirror view serves them all for the page's lifetime.
// The open files list mirrors each caret line, so the menu can show it.
// `:wall` saves the open files that are not shown through the devices they belong to.
const editor: EditorWorkspace = new EditorWorkspace(api, queryClient, {
    onCaretLine: (caret) => {
        updateUserState({ api, queryClient, store }, (current) => {
            const openFiles = setOpenFileLine(current.openFiles, caret);

            return openFiles === current.openFiles
                ? current
                : { ...current, openFiles };
        });
    },
    saveInBackground: (keys) =>
        saveFilesInBackground(
            {
                api,
                queryClient,
                editor,
                onSaved: (key) => languageServers.fileSaved(key),
            },
            keys,
        ),
    leaveDefinition: () => {
        const { resolvedLocation, location } = router.state;
        const from = location.state.definitionJumpFrom;

        if (from === undefined) {
            return false;
        }

        // A second press while the first one still loads must not skip an entry.
        if (
            resolvedLocation !== undefined &&
            historyEntryKey(resolvedLocation) === historyEntryKey(location)
        ) {
            editor.requestFocus(from);
            router.history.back();
        }

        return true;
    },
});

editor.start(window);
installQuitBlockers(window, { editor, uploads, queryClient });

// The lists of references belong to history entries, so they outlive the pages showing them.
const referenceSearches = new ReferenceSearches();

// A language server keeps every loaded file of its project open, whichever route is on screen,
// so its connection belongs to the page like the buffers do. It only attaches to servers the
// user started; the LSP client loads with the first connection.
const languageServers: LanguageServers = new LanguageServers({
    documents: editor,
    origins: new LanguageServerOrigins(window.sessionStorage),
    openSocket: (request) =>
        new WebSocket(
            api.getLanguageServerWebSocketUrl(
                request.target.agentId,
                request.serverId,
                { window: request.windowId, takeOver: request.takeOver },
            ),
        ),
    createClient: async (options) => {
        const { LanguageServerClient } =
            await import("#ui/features/language-server/client/client.ts");

        return new LanguageServerClient(options);
    },
    openLocation: (agentId, location) => {
        const agent = findCachedAgent(queryClient, api, agentId);

        if (agent === undefined) {
            return;
        }

        const { resolvedLocation, location: current } = router.state;
        const entry = historyEntryKey(resolvedLocation ?? current);
        // Back from the opened place returns to this history entry, and to this place in it.
        const from = editor.rememberPlace(entry);
        editor.requestFocus(getOpenFileKey({ agentId, path: location.path }));
        const route = browserRoute(agent, location.path);
        void router.navigate({
            ...route,
            state: {
                ...route.state,
                definitionJumpFrom: from ?? undefined,
                definitionJumpEntry: entry,
            },
            search: { rev: undefined },
            hash: formatEditorPosition(location.position),
        });
    },
    showReferences: (request) => {
        const { resolvedLocation, location: current } = router.state;
        referenceSearches.start(
            historyEntryKey(resolvedLocation ?? current),
            request,
        );
    },
    onServersChanged: (agentId) => {
        void invalidateLanguageServers(queryClient, agentId);
    },
    onSessionEnded: () => api.notifySessionEnded(),
});

// The vault's lock state belongs to the page, not a route: an unlock in one place must serve
// the editor, uploads and downloads alike, and the kept key is restored once here.
const vault = new VaultSession(api);

void vault.start();

// One registry owns every window-level shortcut, so the order in which commands claim a key
// is decided by explicit priority instead of by whichever component registered first.
const shortcuts = new ShortcutRegistry(window);

// Create a new router instance
const router = createRouter({
    routeTree,
    context: {
        api,
        queryClient,
        terminals,
        uploads,
        editor,
        languageServers,
        referenceSearches,
        vault,
        mermaid: new MermaidRenderer(),
    },
    defaultPreload: "intent",
    // A markdown preview with a fragment scrolls to it, or back to where the reader left,
    // itself and once per history entry. The router would scroll to the fragment on every
    // render, so the refresh on window focus and Back jumped to it.
    scrollRestoration: (options) =>
        options.location.hash === "" ||
        // The router's search type is not known yet while it is being created.
        new URLSearchParams(options.location.searchStr).get("preview") !==
            "true",
    defaultStructuralSharing: true,
    defaultPreloadStaleTime: 0,
    // Replaces TanStack's bare "Something went wrong!" panel with themed details.
    defaultErrorComponent: RouteError,
});

/**
 * How long one navigation to the login page gets before another 401 starts it again. The page
 * keeps running until the next one loads, and the desktop app signs in before it loads one,
 * so without the pause every request in between would begin the sign-in anew.
 */
const LOGIN_NAVIGATION_MS = 10_000;

let loginNavigationStartedAt = Number.NEGATIVE_INFINITY;

// Any 401 means the session ended, so reload into the login form with the current URL as the
// return path. The reload also drops cached server state that belongs to the old session.
api.setUnauthorizedHandler(() => {
    // The login form's own requests answer 401 for wrong credentials, which must not loop.
    if (router.matchRoute({ to: "/login" })) {
        return;
    }

    if (performance.now() - loginNavigationStartedAt < LOGIN_NAVIGATION_MS) {
        return;
    }

    loginNavigationStartedAt = performance.now();

    const returnPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;

    window.location.replace(
        router.buildLocation({
            to: "/login",
            search: { redirect: returnPath },
        }).href,
    );
});

// Register the router instance for type safety
declare module "@tanstack/react-router" {
    interface Register {
        router: typeof router;
    }
}

// Links built from a device record its id, so the device route can tell a deliberate choice
// of a device from navigation inside the page that is open (see `deviceRoute`).
// An entry opened by a jump to a definition records the buffer key of the file the jump left,
// so Vim's `gb` knows that going back returns from a jump, also after a reload. It also records
// the history entry it left, because the router adds no entry for a location that only repeats
// the current one, such as the reference on the very line another list of references led to.
declare module "@tanstack/history" {
    interface HistoryState {
        deviceId?: string;
        definitionJumpFrom?: string;
        definitionJumpEntry?: string;
    }
}

// Render the app
const rootElement = document.getElementById("app");

if (rootElement && !rootElement.innerHTML) {
    const root = ReactDOM.createRoot(rootElement);
    root.render(
        <StrictMode>
            <Provider store={store}>
                <ShortcutRegistryContext value={shortcuts}>
                    <QueryClientProvider client={queryClient}>
                        <RouterProvider router={router} />
                    </QueryClientProvider>
                </ShortcutRegistryContext>
            </Provider>
        </StrictMode>,
    );
}
