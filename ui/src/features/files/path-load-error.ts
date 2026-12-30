import { ApiError } from "#ui/api/api-transport.ts";

export type PathLoadError = {
    type: "missing" | "unreadable";
    message: string;
};

/** Converts expected filesystem lookup failures into navigable in-page states. */
export function getPathLoadError(cause: unknown): PathLoadError | null {
    if (!(cause instanceof ApiError)) {
        return null;
    }

    if (cause.status === 404) {
        return { type: "missing", message: cause.message };
    }

    if (cause.status === 403) {
        return { type: "unreadable", message: cause.message };
    }

    return null;
}
