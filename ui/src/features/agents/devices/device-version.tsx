import type { BinaryIdentity } from "#bindings";
import { Tooltip } from "#ui/components/tooltip.tsx";

/** The server build every device is compared with. */
export type ServerBinary = { version: string; git_rev: string };

/**
 * The agent version in a device's secondary line. A matching version is the normal case and
 * stays quiet; one that differs from the server stands out, because such an agent should be
 * upgraded. Two builds of the same version differ only in their revision, which is then shown
 * too. Everything else about the build is in the tooltip.
 */
export function DeviceVersion(props: {
    binary: BinaryIdentity;
    server: ServerBinary;
}) {
    const { binary, server } = props;
    const isVersionEqual = binary.version === server.version;
    const isEqual = isVersionEqual && binary.git_rev === server.git_rev;
    const rev = binary.git_rev.slice(0, 7);
    const isDirty = binary.git_dirty || binary.version_dirty;

    return (
        <Tooltip
            // Above the link that is stretched over the row.
            className="relative z-10"
            content={`${
                isEqual
                    ? "Same build as the server."
                    : `Differs from the server, which runs ${server.version} (${server.git_rev.slice(0, 7)}).`
            } Revision ${rev}${isDirty ? ", built from uncommitted or untagged source" : ""}.`}
        >
            <span
                className={
                    isEqual
                        ? "font-mono"
                        : "rounded bg-amber-500/15 px-1 font-mono text-amber-300"
                }
            >
                {isVersionEqual && !isEqual
                    ? `${binary.version} ${rev}`
                    : binary.version}
                {isDirty ? " dirty" : ""}
            </span>
        </Tooltip>
    );
}
