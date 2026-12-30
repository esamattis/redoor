import type * as React from "react";
import { X } from "lucide-react";
import { getRouteApi } from "@tanstack/react-router";

import { Button } from "#ui/components/button";
import { IconButton } from "#ui/components/icon-button";
import { Toast } from "#ui/components/toast";
import { statusText } from "#ui/language-server/status";
import type {
    EditorLanguageServer,
    EditorLanguageServerProject,
} from "#ui/language-server/use-editor-language-server";
import { setLanguageServerConfig, useUserState } from "#ui/user-state";
import { getErrorMessage } from "#ui/utils/error";

const rootRouteApi = getRouteApi("__root__");

/**
 * Whether the row above the text has something to say. A turned off suggestion also silences
 * ordinary stops, but not a crash of a server the user started, and nothing is offered for a
 * dependency's source or when there is nothing to start.
 */
function shouldShowBanner(project: EditorLanguageServerProject): boolean {
    if (project.isOfferDismissed) {
        return false;
    }

    switch (project.status.type) {
        case "in_use":
        case "lost":
            return true;
        case "off":
            return (
                project.canSuggest && project.canStart && project.config.suggest
            );
        case "stopped":
            return (
                project.canSuggest &&
                (project.config.suggest || project.status.reason === "failed")
            );
        default:
            return false;
    }
}

/** Offers the action that fits the status, in the size of the banner. */
function BannerAction(props: { project: EditorLanguageServerProject }) {
    const { project } = props;

    if (project.status.type === "in_use") {
        return (
            <Button
                type="button"
                size="sm"
                tooltip="Use the server in this window; the other one loses it"
                onClick={project.takeOver}
            >
                Take over
            </Button>
        );
    }

    if (project.status.type === "lost") {
        return (
            <Button type="button" size="sm" onClick={project.reconnect}>
                Reconnect
            </Button>
        );
    }

    return project.canStart ? (
        <Button
            type="button"
            size="sm"
            tooltip={`Run it on the device in ${project.target.projectRoot}`}
            onClick={() => project.start(null)}
        >
            Start
        </Button>
    ) : null;
}

/**
 * The row between the toolbar and the text that offers to start a found language server and
 * says why one is not available. It takes its own height instead of floating, so it never
 * covers code, and stays out of the way of typing.
 */
function LanguageServerBanner(props: {
    agentId: string;
    project: EditorLanguageServerProject;
}): React.ReactNode {
    const { project } = props;
    const [, setUserState] = useUserState();

    if (!shouldShowBanner(project)) {
        return null;
    }

    const name = project.target.name;
    const isSuggestion = project.status.type === "off";

    return (
        <div
            role="region"
            aria-label="Language server"
            className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-800 bg-slate-900/50 px-3 py-1.5 text-sm text-slate-300"
        >
            <span
                role="status"
                className="line-clamp-3 min-w-0 flex-1 basis-40 wrap-break-word"
            >
                {isSuggestion
                    ? `${name} language server found`
                    : `${name} language server: ${statusText(project.status)}`}
            </span>
            <div className="flex items-center gap-1">
                <BannerAction project={project} />
                {isSuggestion ? (
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        tooltip="Turn this suggestion off; the toolbar's language server menu can turn it on again"
                        onClick={() =>
                            setUserState((current) => ({
                                ...current,
                                languageServers: setLanguageServerConfig(
                                    current.languageServers,
                                    {
                                        ...project.config,
                                        agentId: props.agentId,
                                        path: project.target.projectRoot,
                                        suggest: false,
                                    },
                                ),
                            }))
                        }
                    >
                        Don't suggest for this project
                    </Button>
                ) : null}
                <IconButton
                    type="button"
                    label="Dismiss language server message"
                    tooltip="Hide until the page is reloaded"
                    variant="ghost"
                    size="xl"
                    onClick={project.dismissOffer}
                >
                    <X className="h-4 w-4" aria-hidden="true" />
                </IconButton>
            </div>
        </div>
    );
}

/** Everything the language server has to say above the editor's text. */
export function EditorLanguageServerNotices(props: {
    agentId: string;
    languageServer: EditorLanguageServer;
}) {
    const { languageServers } = rootRouteApi.useRouteContext();
    const { project, notice, actions } = props.languageServer;
    const failed = [actions.start, actions.remove].find(
        (mutation) => mutation.isError,
    );

    return (
        <>
            {project === null ? null : (
                <LanguageServerBanner
                    agentId={props.agentId}
                    project={project}
                />
            )}
            {notice === null ? null : (
                <Toast
                    key={notice.id}
                    tone="info"
                    dismissAriaLabel="Dismiss language server notice"
                    onDismiss={() => languageServers.dismissNotice()}
                >
                    {notice.message}
                </Toast>
            )}
            {failed === undefined ? null : (
                <Toast
                    tone="error"
                    dismissAriaLabel="Dismiss language server error"
                    onDismiss={() => failed.reset()}
                >
                    {getErrorMessage(
                        failed.error,
                        "The language server request failed",
                    )}
                </Toast>
            )}
        </>
    );
}
