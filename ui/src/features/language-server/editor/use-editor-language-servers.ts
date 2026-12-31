import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import type { LanguageServerInfo } from "#bindings/LanguageServerInfo";
import type { Agent } from "#ui/api/api-client.ts";
import {
    discoverySpec,
    languageServerTimeouts,
} from "#ui/features/language-server/config/config.ts";
import {
    fileExtension,
    guessLanguageId,
    languageIdForPath,
} from "#ui/features/language-server/client/files.ts";
import type {
    LanguageServers,
    LanguageServersSnapshot,
} from "#ui/features/language-server/language-servers.ts";
import {
    isLanguageServersUnsupportedError,
    languageServerDiscoveryQueryOptions,
    languageServerListQueryOptions,
} from "#ui/features/language-server/queries.ts";
import {
    candidateTarget,
    isDependencyPath,
    isLiveServer,
    languageServerTargetKey,
    projectServer,
    selectLanguageServers,
} from "#ui/features/language-server/selection.ts";
import type {
    LanguageServerSelection,
    LanguageServerTarget,
} from "#ui/features/language-server/selection.ts";
import { editorLanguageServerStatus } from "#ui/features/language-server/status.ts";
import { useLanguageServerActions } from "#ui/features/language-server/use-language-server-actions.ts";
import {
    effectiveLanguageServerConfigs,
    resolveLanguageServerConfig,
    resolveServerConfig,
} from "#ui/features/language-server/config/config-scopes.ts";
import { useUserState } from "#ui/state/user-state.ts";
import type { LanguageServerConfig } from "#ui/state/language-server-schema.ts";

const rootRouteApi = getRouteApi("__root__");

/** What the page knows that a selected server is described with. */
type ProjectContext = {
    agentId: string;
    filePath: string;
    configs: readonly LanguageServerConfig[];
    /** Every listed run of the device. */
    servers: readonly LanguageServerInfo[];
    snapshot: LanguageServersSnapshot;
    languageServers: LanguageServers;
    actions: ReturnType<typeof useLanguageServerActions>;
};

/**
 * Completes a selected server with its configuration, its state and everything a click can do
 * with it. The list is empty when the server's configuration is gone.
 */
function describeProject(
    selection: LanguageServerSelection,
    context: ProjectContext,
) {
    const { agentId, filePath, servers, languageServers, actions } = context;
    const extension = fileExtension(filePath);
    const { target, server } = selection;
    const targetKey = languageServerTargetKey(target);

    // Discovery used the configs that apply to the file, so the same ones must start what it
    // found. Another project's server has nothing to do with the file's own path.
    const resolved =
        selection.candidate === null && server !== null
            ? resolveServerConfig(context.configs, agentId, server)
            : resolveLanguageServerConfig(context.configs, {
                  agentId,
                  path: filePath,
                  id: target.configId,
              });

    const config = resolved.effective;

    if (config === null) {
        return [];
    }

    const connection = context.snapshot.connections.get(targetKey) ?? null;

    const isStarting = actions.starting.some(
        (run) =>
            run.config.id === target.configId &&
            run.projectRoot === target.projectRoot,
    );

    const status = isStarting
        ? ({ type: "starting" } as const)
        : editorLanguageServerStatus({ connection, server, servers });

    const offerId = `${targetKey}:${status.type}:${connection?.serverId ?? server?.id ?? ""}`;

    const members = [
        target,
        ...selection.alternatives.map((alternative) =>
            candidateTarget(agentId, alternative),
        ),
    ];

    /** The group's live runs other than the one of `keep`, which must end before it starts. */
    const liveRivals = (keep: LanguageServerTarget) =>
        servers
            .filter(
                (run) =>
                    isLiveServer(run) &&
                    members.some(
                        (member) =>
                            languageServerTargetKey(member) !==
                                languageServerTargetKey(keep) &&
                            member.configId === run.config_id &&
                            member.projectRoot === run.project_root,
                    ),
            )
            .map((run) => run.id);

    return [
        {
            ...selection,
            key: targetKey,
            languageId:
                languageIdForPath(filePath, config.languages) ??
                languageIdForPath(filePath) ??
                (extension === null ? "plaintext" : guessLanguageId(extension)),
            /** The live run as far as this window knows, which stop and restart act on. */
            liveServerId:
                server !== null && isLiveServer(server) ? server.id : null,
            config,
            savedConfig: resolved.saved,
            status,
            /** Whether the server can be started: discovery found an executable or it is already running. */
            canStart:
                (selection.candidate?.executable ?? null) !== null ||
                server !== null,
            isOfferDismissed: context.snapshot.dismissed.has(offerId),
            dismissOffer: () => languageServers.dismiss(offerId),
            /** Starts the project's server, or replaces the current run by a new one. */
            start: (
                replaces: string | null,
                startConfig: LanguageServerConfig = config,
            ) =>
                actions.start.mutate({
                    config: startConfig,
                    projectRoot: target.projectRoot,
                    replaces,
                    stops: liveRivals(target),
                }),
            /** Installed servers of the same group, each of which can take this one's place. */
            replacements: selection.alternatives.flatMap((alternative) => {
                const other = resolveLanguageServerConfig(context.configs, {
                    agentId,
                    path: filePath,
                    id: alternative.config_id,
                }).effective;

                return alternative.executable === null || other === null
                    ? []
                    : [
                          {
                              id: alternative.config_id,
                              name: alternative.name,
                              start: () =>
                                  actions.start.mutate({
                                      config: other,
                                      projectRoot: alternative.project_root,
                                      replaces: null,
                                      stops: liveRivals(
                                          candidateTarget(agentId, alternative),
                                      ),
                                  }),
                          },
                      ];
            }),
            stop: (id: string) => actions.remove.mutate(id),
            takeOver: () => languageServers.takeOver(target),
            reconnect: () => languageServers.reconnect(target),
        },
    ];
}

/** Stands for a list that has not loaded, with one identity so it causes no renders. */
const NO_SERVERS: never[] = [];

/**
 * Finds the language servers of the file in the editor, attaches this window to those that run
 * and gives the toolbar and the banner what they show. Everything here only reads and attaches;
 * starting a server is left to `start`, which a click calls. Empty `projects` means no server
 * currently matches this file, though the toolbar menu still allows adding one.
 */
export function useEditorLanguageServers(props: {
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

    const extension = fileExtension(filePath);
    const origin = languageServers.originOf(agent.id, filePath);

    const matchingConfigs = React.useMemo(() => {
        if (!props.enabled || extension === null) {
            return [];
        }

        return effectiveLanguageServerConfigs(
            userState.languageServers,
            agent.id,
            filePath,
        ).filter((config) => config.languages[extension] !== undefined);
    }, [
        agent.id,
        extension,
        filePath,
        props.enabled,
        userState.languageServers,
    ]);

    const discoverySpecs = React.useMemo(
        () => matchingConfigs.map(discoverySpec),
        [matchingConfigs],
    );

    const canDiscover = props.enabled && discoverySpecs.length > 0;
    const shouldList = canDiscover || (props.enabled && origin !== null);

    const discovery = useQuery({
        ...languageServerDiscoveryQueryOptions(agent, filePath, discoverySpecs),
        enabled: canDiscover,
    });

    const list = useQuery({
        ...languageServerListQueryOptions(agent),
        enabled: shouldList,
    });

    const servers = list.data?.servers ?? NO_SERVERS;

    // A dependency reached from a project needs no discovery to stay on that project's server.
    const isKnown =
        shouldList &&
        list.data !== undefined &&
        (!canDiscover || !discovery.isPending || isDependencyPath(filePath));

    const originServer =
        origin === null ? null : projectServer(servers, origin);

    const selections = isKnown
        ? selectLanguageServers({
              agentId: agent.id,
              path: filePath,
              discovered: canDiscover ? (discovery.data ?? null) : null,
              origin,
              originGroup:
                  originServer === null
                      ? null
                      : (resolveServerConfig(
                            userState.languageServers,
                            agent.id,
                            originServer,
                        ).effective?.group ?? null),
              servers,
          })
        : [];

    const actions = useLanguageServerActions(
        agent,
        languageServerTimeouts(userState),
    );

    const projects = selections.flatMap((selection) =>
        describeProject(selection, {
            agentId: agent.id,
            filePath,
            configs: userState.languageServers,
            servers,
            snapshot,
            languageServers,
            actions,
        }),
    );

    const showFile = React.useEffectEvent(() => {
        languageServers.showFile({
            bufferKey,
            path: filePath,
            servers: projects.map(({ target, languageId }) => ({
                target,
                languageId,
            })),
        });
    });

    // Nothing is looked up for a file without any configuration, which is an answer too: its
    // last one may just have been deleted, and the file must let go of that server.
    const hasNoServers = props.enabled && !shouldList;

    // A failed or unfinished lookup says nothing, so the file then keeps what it has.
    const usedServers =
        hasNoServers || (isKnown && !discovery.isError)
            ? JSON.stringify(
                  projects.map((project) => [project.key, project.languageId]),
              )
            : null;

    // Before attaching, so the file's document opens as soon as the server is ready.
    React.useEffect(() => {
        if (usedServers === null) {
            return;
        }

        showFile();

        return () => languageServers.leaveFile(bufferKey);
    }, [bufferKey, filePath, languageServers, usedServers]);

    const attachToLiveServers = React.useEffectEvent(() => {
        for (const { server, target } of projects) {
            if (server !== null && isLiveServer(server)) {
                languageServers.attach(target, server.id, !server.attached);
            }
        }
    });

    const serverIds = projects
        .map((project) => `${project.key}:${project.server?.id ?? ""}`)
        .join();
    const listedAt = list.dataUpdatedAt;

    // Runs once per answer of the list and not on every change of the connection, so a server
    // that refuses this window is not asked again until there is something new to know.
    React.useEffect(() => {
        if (listedAt > 0) {
            attachToLiveServers();
        }
    }, [listedAt, serverIds]);

    return {
        /** One entry per server the file uses or could use, the most preferred first. */
        projects,
        matchingConfigs,
        isUnsupported:
            isLanguageServersUnsupportedError(discovery.error) ||
            isLanguageServersUnsupportedError(list.error),
        notice: snapshot.notice,
        actions,
    };
}

export type EditorLanguageServers = ReturnType<typeof useEditorLanguageServers>;

/** One server that fits the file, running or not. */
export type EditorLanguageServerProject =
    EditorLanguageServers["projects"][number];
