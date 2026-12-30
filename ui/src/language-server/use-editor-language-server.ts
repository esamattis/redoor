import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import type { Agent } from "#ui/api-client";
import { languageIdForPath } from "#ui/language-server/files";
import {
    languageServerDiscoveryQueryOptions,
    languageServerListQueryOptions,
} from "#ui/language-server/queries";
import {
    isDependencyPath,
    isLiveServer,
    languageServerTargetKey,
    selectLanguageServer,
} from "#ui/language-server/selection";
import { editorLanguageServerStatus } from "#ui/language-server/status";
import { useLanguageServerActions } from "#ui/language-server/use-language-server-actions";
import { getLanguageServerConfig, useUserState } from "#ui/user-state";

const rootRouteApi = getRouteApi("__root__");

/** Stands for a list that has not loaded, with one identity so it causes no renders. */
const NO_SERVERS: never[] = [];

/**
 * Finds the language server of the file in the editor, attaches this window when one runs and
 * gives the toolbar and the banner what they show. Everything here only reads and attaches;
 * starting a server is left to `start`, which a click calls. Null `project` means the file has
 * no server to talk about.
 */
export function useEditorLanguageServer(props: {
    agent: Agent;
    filePath: string;
    bufferKey: string;
    /**
     * False for text that must not or cannot reach a server: encrypted files, committed
     * revisions and files that have not loaded.
     */
    enabled: boolean;
}) {
    const { languageServers } = rootRouteApi.useRouteContext();
    const { agent, filePath, bufferKey } = props;
    const [userState] = useUserState();

    const snapshot = React.useSyncExternalStore(
        languageServers.subscribe,
        languageServers.getSnapshot,
    );

    const enabled = props.enabled && languageIdForPath(filePath) !== null;

    const discovery = useQuery({
        ...languageServerDiscoveryQueryOptions(agent, filePath),
        enabled,
    });

    const list = useQuery({
        ...languageServerListQueryOptions(agent),
        enabled,
    });

    const servers = list.data?.servers ?? NO_SERVERS;

    // A dependency reached from a project needs no discovery to stay on that project's server.
    const isKnown =
        enabled &&
        list.data !== undefined &&
        (!discovery.isPending || isDependencyPath(filePath));

    const project = isKnown
        ? selectLanguageServer({
              agentId: agent.id,
              path: filePath,
              candidate: discovery.data ?? null,
              origin: languageServers.originOf(agent.id, filePath),
              servers,
          })
        : null;

    const actions = useLanguageServerActions(agent);
    const kind = project?.target.kind;
    const projectRoot = project?.target.projectRoot;

    // Before attaching, so the file's document opens as soon as the server is ready.
    React.useEffect(() => {
        if (kind === undefined || projectRoot === undefined) {
            return;
        }

        languageServers.showFile({
            bufferKey,
            path: filePath,
            target: { agentId: agent.id, kind, projectRoot },
        });

        return () => languageServers.leaveFile(bufferKey);
    }, [agent.id, bufferKey, filePath, kind, languageServers, projectRoot]);

    const attachToLiveServer = React.useEffectEvent(() => {
        if (
            project !== null &&
            project.server !== null &&
            isLiveServer(project.server)
        ) {
            languageServers.attach(
                project.target,
                project.server.id,
                !project.server.attached,
            );
        }
    });

    const serverId = project?.server?.id;
    const listedAt = list.dataUpdatedAt;

    // Runs once per answer of the list and not on every change of the connection, so a server
    // that refuses this window is not asked again until there is something new to know.
    React.useEffect(() => {
        if (serverId !== undefined && listedAt > 0) {
            attachToLiveServer();
        }
    }, [listedAt, projectRoot, serverId]);

    if (project === null) {
        return { project: null, notice: snapshot.notice, actions };
    }

    const targetKey = languageServerTargetKey(project.target);
    const connection = snapshot.connections.get(targetKey) ?? null;

    const config = getLanguageServerConfig(userState.languageServers, {
        agentId: agent.id,
        configRoot: project.configRoot,
        kind: project.target.kind,
    });

    const status = actions.start.isPending
        ? ({ type: "starting" } as const)
        : editorLanguageServerStatus({
              connection,
              server: project.server,
              servers,
          });

    const offerId = `${targetKey}:${status.type}:${connection?.serverId ?? project.server?.id ?? ""}`;

    /** Starts the project's server, or replaces the current run by a new one. */
    const start = (replaces: string | null, startConfig = config) => {
        actions.start.mutate({
            config: startConfig,
            projectRoot: project.target.projectRoot,
            replaces,
        });
    };

    return {
        project: {
            ...project,
            /** The live run as far as this window knows, which stop and restart act on. */
            liveServerId:
                project.server !== null && isLiveServer(project.server)
                    ? project.server.id
                    : null,
            config,
            status,
            /** Whether the server can be started: redoor found one or the user named one. */
            canStart:
                config.command !== null ||
                (project.candidate?.executable ?? null) !== null,
            isOfferDismissed: snapshot.dismissed.has(offerId),
            dismissOffer: () => languageServers.dismiss(offerId),
            start,
            stop: (id: string) => actions.remove.mutate(id),
            takeOver: () => languageServers.takeOver(project.target),
            reconnect: () => languageServers.reconnect(project.target),
        },
        notice: snapshot.notice,
        actions,
    };
}

export type EditorLanguageServer = ReturnType<typeof useEditorLanguageServer>;

/** The part of the hook's answer that exists once a server fits the file. */
export type EditorLanguageServerProject = NonNullable<
    EditorLanguageServer["project"]
>;
