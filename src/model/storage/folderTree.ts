/** The folder tree of a sidebar tab, as Foundry builds it. */
export interface FolderNode<Entry, Folder> {
    /** null at the root. */
    folder: Folder | null;
    children: FolderNode<Entry, Folder>[];
    entries: Entry[];
}

/**
 * The tree with only the entries that pass `keepEntry`, and the folders that
 * have any of those in them or pass `keepFolder` (with the folders around
 * them). Foundry shares the tree between tabs: this one is a copy.
 */
export function filterTree<Entry, Folder>(
    node: FolderNode<Entry, Folder>,
    keepEntry: (entry: Entry) => boolean,
    keepFolder: (folder: Folder) => boolean,
): FolderNode<Entry, Folder> {
    const children = node.children
        .map((child) => filterTree(child, keepEntry, keepFolder))
        .filter(
            (child) =>
                child.children.length > 0 ||
                child.entries.length > 0 ||
                (child.folder !== null && keepFolder(child.folder)),
        );
    return { ...node, children, entries: node.entries.filter(keepEntry) };
}
