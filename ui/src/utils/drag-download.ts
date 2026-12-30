import type { Agent } from "#ui/api-client";
import { joinBrowserPath } from "#ui/components/browser/utils";
import { getDirectoryArchiveName } from "#ui/utils/archive";

/**
 * Marks a drag that offers downloads. Some platforms present such a drag to pages as a file,
 * so the upload drop target needs this to tell it from files dragged in from outside.
 */
export const DRAG_DOWNLOAD_TYPE = "application/x-redoor-download";

/**
 * Reverse proxies commonly refuse request lines over 8 KiB (nginx by default), and the
 * browser would only show that as a failed download after the drop.
 */
const MAX_DRAG_URL_LENGTH = 8000;

/** One listed entry offered by a drag. */
export type DraggedEntry = { name: string; isDirectory: boolean };

/** What the browser downloads when a drag is dropped outside it. */
export type DragDownload = { url: string; fileName: string };

/**
 * Chooses the download for dragged entries of one directory: a lone entry is downloaded like
 * from its menu, and several become one archive because a drag can carry a single download.
 * Returns null when the entries do not fit in a URL.
 */
export function getDragDownload(props: {
    agent: Agent;
    directoryPath: string;
    entries: DraggedEntry[];
    /** The commit whose listing is shown; undefined for the working tree. */
    commitId: string | undefined;
}): DragDownload | null {
    const [first] = props.entries;

    if (first === undefined) {
        return null;
    }

    if (props.entries.length === 1) {
        const path = joinBrowserPath(props.directoryPath, first.name);

        return {
            url:
                props.commitId === undefined
                    ? props.agent.getRawUrl(path, { download: true })
                    : props.agent.getGitDownloadUrl(path, props.commitId),
            fileName: first.isDirectory
                ? getDirectoryArchiveName(first.name)
                : first.name,
        };
    }

    const url = props.agent.getSelectionDownloadUrl(
        props.directoryPath,
        props.entries.map((entry) => entry.name),
        props.commitId,
    );

    if (url.length > MAX_DRAG_URL_LENGTH) {
        return null;
    }

    const directoryName = props.directoryPath.split("/").at(-1) ?? "";

    return {
        url,
        fileName:
            directoryName === ""
                ? "selection.tar.gz"
                : `${directoryName}-selection.tar.gz`,
    };
}

/**
 * Only Chromium turns a dragged URL into a downloaded file, and nothing on `DataTransfer`
 * reveals it, so the browser has to be recognized by name.
 */
export function supportsDragDownload(): boolean {
    return /Chrome\//.test(navigator.userAgent);
}

/** Makes a drag drop its download as a file wherever the user releases it. */
export function setDragDownload(
    dataTransfer: DataTransfer,
    download: DragDownload,
) {
    // The value is `type:name:url`, so a colon in the name would end it early.
    const fileName = download.fileName.replaceAll(":", "_");

    dataTransfer.effectAllowed = "copyLink";
    dataTransfer.setData(
        "DownloadURL",
        `application/octet-stream:${fileName}:${download.url}`,
    );
    dataTransfer.setData(DRAG_DOWNLOAD_TYPE, "1");
}

/** Shows how many entries a drag carries, since the browser would draw only the grabbed one. */
export function setDragCountImage(dataTransfer: DataTransfer, count: number) {
    const image = document.createElement("div");
    image.textContent = `${count} items (.tar.gz)`;
    // Outside the viewport but rendered, because the browser snapshots a painted element.
    image.className =
        "fixed -top-96 left-0 rounded bg-slate-800 px-3 py-1.5 text-sm text-slate-100";
    document.body.append(image);
    dataTransfer.setDragImage(image, 0, 0);
    // The snapshot is taken when the dragstart event ends.
    setTimeout(() => image.remove(), 0);
}
