import { EditorLanguageServerNotices } from "#ui/components/language-server/editor-banner";
import { EditorLanguageServerMenu } from "#ui/components/language-server/editor-status-menu";
import { useEditorLanguageServers } from "#ui/language-server/use-editor-language-servers";

/**
 * Connects the shown file to its language servers and builds what the editor shows about it:
 * the toolbar's menu and the notices above the text. Both come from one hook call, so they
 * can never disagree about a server's state or an action in progress. The menu is shown for
 * any editable file (once the agent is known to support language servers) so users can add or
 * configure custom language servers for arbitrary file types.
 */
export function useEditorLanguageServerChrome(
    props: Parameters<typeof useEditorLanguageServers>[0],
) {
    const languageServers = useEditorLanguageServers(props);

    return {
        menu:
            !props.enabled || languageServers.isUnsupported ? null : (
                <EditorLanguageServerMenu
                    // Another file may use other projects, whose dialog must not stay open.
                    key={`${props.agent.id}:${props.filePath}`}
                    agent={props.agent}
                    filePath={props.filePath}
                    projects={languageServers.projects}
                    matchingConfigs={languageServers.matchingConfigs}
                />
            ),
        notices: (
            <EditorLanguageServerNotices
                agentId={props.agent.id}
                languageServers={languageServers}
            />
        ),
    };
}
