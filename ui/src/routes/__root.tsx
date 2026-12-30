import { Outlet, createRootRouteWithContext } from "@tanstack/react-router";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { TanStackDevtools } from "@tanstack/react-devtools";
import type { QueryClient } from "@tanstack/react-query";

import type { ApiClient } from "#ui/api/api-client.ts";
import type { TerminalSessions } from "#ui/features/terminal/terminal-sessions.ts";
import type { UploadQueue } from "#ui/features/transfers/uploads/upload-queue.ts";
import type { EditorWorkspace } from "#ui/features/editor/open-files/editor-workspace.ts";
import type { VaultSession } from "#ui/features/vault/vault-session.ts";
import type { LanguageServers } from "#ui/features/language-server/language-servers.ts";
import type { ReferenceSearches } from "#ui/features/language-server/references/reference-searches.ts";
import type { MermaidRenderer } from "#ui/features/preview/mermaid-renderer.ts";

interface AppRouterContext {
    api: ApiClient;
    queryClient: QueryClient;
    /** Owns every terminal shell, so tabs outlive routes and components. */
    terminals: TerminalSessions;
    /** Owns the upload queue, so uploads continue while the user navigates. */
    uploads: UploadQueue;
    /** Owns the single editor view and open files' buffers, so they outlive the editor route. */
    editor: EditorWorkspace;
    /** Owns the connections to language servers, which open files keep across routes. */
    languageServers: LanguageServers;
    /** Holds the lists of references, which Back returns to. */
    referenceSearches: ReferenceSearches;
    /** Holds the unlocked vault keys of this tab, shared with the other tabs. */
    vault: VaultSession;
    /** Draws markdown previews' Mermaid diagrams in one sandboxed frame shared by every preview. */
    mermaid: MermaidRenderer;
}

/**
 * Provides the router context and developer tools to every page. The authenticated shell
 * lives in the `_app` layout route, so public pages such as the login form are not wrapped
 * by it.
 */
export const Route = createRootRouteWithContext<AppRouterContext>()({
    component: RootRoute,
});

/** Renders the matched page next to the devtools, which are useful on every page. */
function RootRoute() {
    return (
        <>
            <Outlet />
            <TanStackDevtools
                config={{
                    position: "bottom-right",
                }}
                plugins={[
                    {
                        name: "Tanstack Router",
                        render: <TanStackRouterDevtoolsPanel />,
                    },
                ]}
            />
        </>
    );
}
