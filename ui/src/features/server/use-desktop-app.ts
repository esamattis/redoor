import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { serverInfoQueryOptions } from "./server-queries.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Whether the page runs on the desktop app's own server, which has one user without an
 * account, is replaced as a whole and can only be reached from this computer. The one place
 * components ask, so each difference of the app reads the same way. The shell's loader has
 * fetched the server info, so this never waits.
 */
export function useIsDesktopApp(): boolean {
    const { api } = rootRouteApi.useRouteContext();

    return useSuspenseQuery(serverInfoQueryOptions(api)).data.desktop;
}
