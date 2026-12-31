import { Search } from "lucide-react";

import { IconButton } from "#ui/components/icon-button.tsx";
import type { IconButtonSize } from "#ui/components/icon-button.tsx";
import { useCommandHints, withHints } from "#ui/state/keybindings.ts";
import { useAgentSearchNavigation } from "./search-navigation.ts";

/** Opens the shared URL-owned search workflow from any agent-specific toolbar. */
export function SearchButton(props: {
    size: IconButtonSize;
    className?: string;
}) {
    const { openSearch } = useAgentSearchNavigation();
    const hints = useCommandHints("search.open");

    return (
        <IconButton
            type="button"
            label="Search device"
            tooltip={withHints("Search device", hints)}
            variant="ghost"
            size={props.size}
            className={props.className}
            onClick={() => void openSearch()}
        >
            <Search className="h-5 w-5" aria-hidden="true" />
        </IconButton>
    );
}
