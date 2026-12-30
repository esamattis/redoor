import { z } from "zod";

import type { LanguageServerTarget } from "#ui/language-server/selection";

/** The most files remembered, so a long session cannot fill the tab's storage. */
export const MAX_ORIGINS = 200;

/** Where the origins are kept in the tab's session storage. */
const STORAGE_KEY = "redoor:language-server-origins";

const originsSchema = z.array(
    z.object({
        path: z.string(),
        target: z.object({
            agentId: z.string(),
            configId: z.string(),
            name: z.string(),
            projectRoot: z.string(),
        }),
    }),
);

type Origin = z.infer<typeof originsSchema>[number];

/**
 * Remembers which project's server a file was reached from with go to definition. Definitions
 * often lead out of the project, into a dependency whose own root has no server or into a file
 * without any project, while only the server that found the definition knows the file. It names
 * the project and not a server run, so a restarted server is used again, and it lives in the
 * tab's session storage, so a reload keeps it without other tabs seeing it.
 */
export class LanguageServerOrigins {
    /** Oldest first. */
    private origins: Origin[];

    /** Reads what this tab remembered before a reload. */
    constructor(
        private readonly storage: Pick<Storage, "getItem" | "setItem">,
    ) {
        this.origins = this.read();
    }

    /** Remembers the server that led to a file, replacing an earlier one. */
    record(path: string, target: LanguageServerTarget) {
        this.origins = [
            ...this.origins.filter(
                (origin) =>
                    origin.path !== path ||
                    origin.target.agentId !== target.agentId,
            ),
            { path, target },
        ].slice(-MAX_ORIGINS);

        try {
            this.storage.setItem(STORAGE_KEY, JSON.stringify(this.origins));
        } catch {
            // Full or blocked storage only loses the origins on a reload.
        }
    }

    /** The server that led to a file of a device, or null when it was opened directly. */
    get(agentId: string, path: string): LanguageServerTarget | null {
        return (
            this.origins.find(
                (origin) =>
                    origin.path === path && origin.target.agentId === agentId,
            )?.target ?? null
        );
    }

    /** Parses the stored list; anything unreadable counts as nothing remembered. */
    private read(): Origin[] {
        try {
            return originsSchema.parse(
                JSON.parse(this.storage.getItem(STORAGE_KEY) ?? "[]"),
            );
        } catch {
            return [];
        }
    }
}
