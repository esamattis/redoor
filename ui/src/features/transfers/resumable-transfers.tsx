import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "#ui/api/api-client.ts";
import type { PartialActionRequest } from "#bindings/PartialActionRequest";
import { partialsQueryOptions } from "./transfer-queries.ts";
import { queryKeys } from "#ui/api/query-cache.ts";
import { Button } from "#ui/components/button.tsx";
import { formatSize } from "#ui/utils/path.ts";
import { useAgents } from "#ui/features/agents/use-agents.ts";

/** Durable inventory remains available even after transfer history or processes disappear. */
export function ResumableTransfers(props: { api: ApiClient }) {
    const client = useQueryClient();
    const inventory = useQuery(partialsQueryOptions(props.api));
    const agents = useAgents();

    /** Partials record device ids; people recognise devices by name. */
    const deviceName = (agentId: string) =>
        agents.find((agent) => agent.id === agentId)?.name ?? agentId;

    const action = useMutation({
        mutationFn: async (request: {
            partial: PartialActionRequest;
            resume: boolean;
        }): Promise<void> => {
            if (request.resume) await props.api.resumePartial(request.partial);
            else await props.api.discardPartial(request.partial);
        },
        onSuccess: async () => {
            await Promise.all([
                client.invalidateQueries({ queryKey: queryKeys.partials() }),
                client.invalidateQueries({ queryKey: queryKeys.transfers() }),
            ]);
        },
    });

    return (
        <section
            aria-label="Resumable transfers"
            className="mb-6 rounded-lg border border-slate-800 p-4"
        >
            <h2 className="mb-3 text-lg font-semibold">Resumable transfers</h2>
            {inventory.error ? (
                <p role="alert">{inventory.error.message}</p>
            ) : null}
            {action.error ? <p role="alert">{action.error.message}</p> : null}
            {inventory.data?.partials.length === 0 ? (
                <p className="text-sm text-slate-400">No resumable transfers</p>
            ) : null}
            {inventory.data?.partials.map((partial) => (
                <div
                    key={`${partial.dest_agent_id}:${partial.key}`}
                    className="flex flex-wrap items-center gap-3 border-t border-slate-800 py-3"
                >
                    <div className="min-w-0 flex-1 text-sm">
                        <p>
                            {partial.operation}:{" "}
                            {deviceName(partial.source.agent)}:
                            {partial.source.path} →{" "}
                            {deviceName(partial.dest.agent)}:{partial.dest.path}
                        </p>
                        <p className="text-slate-400">
                            {formatSize(partial.partial_bytes)} /{" "}
                            {formatSize(partial.total_bytes)}
                        </p>
                    </div>
                    <Button
                        tooltip="Verify the saved prefix and continue transferring"
                        disabled={action.isPending}
                        onClick={() => action.mutate({ partial, resume: true })}
                    >
                        Resume
                    </Button>
                    <Button
                        tooltip="Remove this partial file"
                        variant="secondary"
                        disabled={action.isPending}
                        onClick={() =>
                            action.mutate({ partial, resume: false })
                        }
                    >
                        Discard
                    </Button>
                </div>
            ))}
        </section>
    );
}
