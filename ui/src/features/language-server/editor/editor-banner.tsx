import type * as React from "react";
import { X } from "lucide-react";
import { getRouteApi } from "@tanstack/react-router";

import { Button } from "#ui/components/button.tsx";
import { IconButton } from "#ui/components/icon-button.tsx";
import { Toast } from "#ui/components/toast.tsx";
import { statusText } from "#ui/features/language-server/status.ts";
import type {
    EditorLanguageServers,
    EditorLanguageServerProject,
} from "./use-editor-language-servers.ts";
import { setLanguageServerConfig } from "#ui/features/language-server/config/config-scopes.ts";
import { useUserState } from "#ui/state/user-state.ts";
import { getErrorMessage } from "#ui/utils/error.ts";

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

/** Offers the action that fits a server's trouble, in the size of the banner. */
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

/** One message of the banner with its actions, which wrap below the text when it is narrow. */
function BannerRow(props: {
    text: string;
    children: React.ReactNode;
    onDismiss: () => void;
}) {
    return (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span
                role="status"
                className="line-clamp-3 min-w-0 flex-1 basis-40 wrap-break-word"
            >
                {props.text}
            </span>
            <div className="flex flex-wrap items-center gap-1">
                {props.children}
                <IconButton
                    type="button"
                    label="Dismiss language server message"
                    tooltip="Hide until the page is reloaded"
                    variant="ghost"
                    size="xl"
                    onClick={props.onDismiss}
                >
                    <X className="h-4 w-4" aria-hidden="true" />
                </IconButton>
            </div>
        </div>
    );
}

/** Joins names the way a sentence does. */
const nameList = new Intl.ListFormat("en", { type: "conjunction" });

/** Offers all found servers in one row, so companions do not take a row of text each. */
function SuggestionRow(props: {
    agentId: string;
    projects: readonly EditorLanguageServerProject[];
}) {
    const { projects } = props;
    const [, setUserState] = useUserState();
    const names = projects.map((project) => project.target.name);
    const isSingle = projects.length === 1;

    return (
        <BannerRow
            text={`${nameList.format(names)} language ${isSingle ? "server" : "servers"} found`}
            onDismiss={() => {
                for (const project of projects) {
                    project.dismissOffer();
                }
            }}
        >
            {projects.map((project) => (
                <Button
                    key={project.key}
                    type="button"
                    size="sm"
                    tooltip={`Run it on the device in ${project.target.projectRoot}`}
                    onClick={() => project.start(null)}
                >
                    {isSingle ? "Start" : `Start ${project.target.name}`}
                </Button>
            ))}
            <Button
                type="button"
                variant="ghost"
                size="sm"
                tooltip={`Turn ${isSingle ? "this suggestion" : "these suggestions"} off; the toolbar's language server menu can turn ${isSingle ? "it" : "them"} on again`}
                onClick={() =>
                    setUserState((current) => ({
                        ...current,
                        languageServers: projects.reduce(
                            (configs, project) =>
                                setLanguageServerConfig(configs, {
                                    ...project.config,
                                    agentId: props.agentId,
                                    path: project.target.projectRoot,
                                    suggest: false,
                                }),
                            current.languageServers,
                        ),
                    }))
                }
            >
                Don't suggest for this project
            </Button>
        </BannerRow>
    );
}

/**
 * The rows between the toolbar and the text that offer to start found language servers and
 * say why one is not available. They take their own height instead of floating, so they never
 * cover code, and stay out of the way of typing.
 */
function LanguageServerBanner(props: {
    agentId: string;
    projects: readonly EditorLanguageServerProject[];
}): React.ReactNode {
    const shown = props.projects.filter(shouldShowBanner);
    const suggested = shown.filter((project) => project.status.type === "off");
    const troubled = shown.filter((project) => project.status.type !== "off");

    if (shown.length === 0) {
        return null;
    }

    return (
        <div
            role="region"
            aria-label="Language server"
            className="flex shrink-0 flex-col gap-1 border-b border-slate-800 bg-slate-900/50 px-3 py-1.5 text-sm text-slate-300"
        >
            {troubled.map((project) => (
                <BannerRow
                    key={project.key}
                    text={`${project.target.name} language server: ${statusText(project.status)}`}
                    onDismiss={project.dismissOffer}
                >
                    <BannerAction project={project} />
                </BannerRow>
            ))}
            {suggested.length === 0 ? null : (
                <SuggestionRow agentId={props.agentId} projects={suggested} />
            )}
        </div>
    );
}

/** Everything the language servers have to say above the editor's text. */
export function EditorLanguageServerNotices(props: {
    agentId: string;
    languageServers: EditorLanguageServers;
}) {
    const { languageServers } = rootRouteApi.useRouteContext();
    const { projects, notice, actions } = props.languageServers;
    const failed = [actions.start, actions.remove].find(
        (mutation) => mutation.isError,
    );

    return (
        <>
            <LanguageServerBanner agentId={props.agentId} projects={projects} />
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
