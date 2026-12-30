import { EditorLanguageServerNotices } from "#ui/components/language-server/editor-banner";
import { EditorLanguageServerMenu } from "#ui/components/language-server/editor-status-menu";
import { useEditorLanguageServer } from "#ui/language-server/use-editor-language-server";

/**
 * Connects the shown file to its language server and builds what the editor shows about it:
 * the toolbar's menu and the notices above the text. Both come from one hook call, so they
 * can never disagree about the server's state or an action in progress.
 */
export function useEditorLanguageServerChrome(
    props: Parameters<typeof useEditorLanguageServer>[0],
) {
    const languageServer = useEditorLanguageServer(props);

    return {
        menu:
            languageServer.project === null ? null : (
                <EditorLanguageServerMenu
                    // Another file may use another project, whose dialog must not stay open.
                    key={languageServer.project.configRoot}
                    agent={props.agent}
                    project={languageServer.project}
                />
            ),
        notices: (
            <EditorLanguageServerNotices languageServer={languageServer} />
        ),
    };
}
