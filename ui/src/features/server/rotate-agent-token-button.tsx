import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";

import { queryKeys } from "#ui/api/query-cache.ts";
import { Button } from "#ui/components/button.tsx";
import { ConfirmationDialog } from "#ui/components/confirmation-dialog.tsx";
import { getErrorMessage } from "#ui/utils/error.ts";

const rootRouteApi = getRouteApi("__root__");

/**
 * Replaces a leaked agent token. The confirmation spells out the manual work it causes,
 * because agents keep running until they reconnect and then fail long after the rotation.
 */
export function RotateAgentTokenButton() {
    const { api } = rootRouteApi.useRouteContext();
    const queryClient = useQueryClient();
    const [isOpen, setIsOpen] = React.useState(false);

    const rotation = useMutation({
        mutationFn: () => api.rotateAgentToken(),
        onSuccess: async () => {
            // Awaited, so the dialog closes on the config that already has the new token.
            await queryClient.invalidateQueries({
                queryKey: queryKeys.serverInfo(),
                exact: true,
            });
            setIsOpen(false);
        },
    });

    return (
        <>
            <Button
                type="button"
                variant="secondary"
                size="sm"
                className="shrink-0"
                tooltip="Replace the agent token, for example after it leaked"
                onClick={() => {
                    rotation.reset();
                    setIsOpen(true);
                }}
            >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                Rotate token
            </Button>
            <ConfirmationDialog
                isOpen={isOpen}
                title="Rotate the agent token?"
                description="Every standalone agent and relay needs the new token in its config. Agents that are connected now stay connected, but cannot reconnect with the old token. Devices this server starts itself get the new token automatically."
                confirmLabel="Rotate token"
                busyLabel="Rotating…"
                isBusy={rotation.isPending}
                errorMessage={
                    rotation.isError
                        ? getErrorMessage(
                              rotation.error,
                              "Could not rotate the token",
                          )
                        : null
                }
                onClose={() => setIsOpen(false)}
                onConfirm={() => rotation.mutate()}
            />
        </>
    );
}
