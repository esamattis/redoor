import { EditorLanguageServerNotices } from "#ui/components/language-server/editor-banner";
import { EditorLanguageServerMenu } from "#ui/components/language-server/editor-status-menu";
import { useEditorLanguageServer } from "#ui/language-server/use-editor-language-server";

/**
 * Connects the shown file to its language server and builds what the editor shows about it:
 * the toolbar's menu and the notices above the text. Both come from one hook call, so they
 * can never disagree about the server's state or an action in progress. The menu is shown for
 * any editable file (once the agent is known to support language servers) so users can add or
 * configure custom language servers for arbitrary file types.
 */
export function useEditorLanguageServerChrome(
    props: Parameters<typeof useEditorLanguageServer>[0],
) {
    const languageServer = useEditorLanguageServer(props);

    const menuKey =
        languageServer.project === null
            ? `unconfigured:${props.filePath}`
            : `${languageServer.project.target.configId}:${languageServer.project.target.projectRoot}`;

    return {
        menu:
            !props.enabled || languageServer.isUnsupported ? null : (
                <EditorLanguageServerMenu
                    // Another file may use another project, whose dialog must not stay open.
                    key={menuKey}
                    agent={props.agent}
                    filePath={props.filePath}
                    project={languageServer.project}
                    matchingConfigs={languageServer.matchingConfigs}
                />
            ),
        notices: (
            <EditorLanguageServerNotices
                agentId={props.agent.id}
                languageServer={languageServer}
            />
        ),
    };
}
