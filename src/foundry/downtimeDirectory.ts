/**
 * The Downtimes tab of the sidebar (GM): Foundry's own list of journal
 * entries, showing only the saved downtimes in it.
 */
import { CONSTANTS } from "../constants";
import { isSavedDowntime } from "../model/storage/compendium";
import { filterTree, type FolderNode } from "../model/storage/folderTree";
import { localize } from "./i18n";
import { notifyWarn } from "./notifications";
import { randomId } from "./utils";

type JournalDocument = Foundry.latest.JournalEntry;
type Folder = Foundry.latest.Folder;

/** Its key in `ui`. Foundry only finds tabs whose names are plain word characters. */
const TAB = "downtime5e";
export const DOWNTIME_ICON = "fa-solid fa-hourglass-half";

export interface DowntimeTabConfig {
    /** The list was drawn. */
    onRender: (element: HTMLElement) => void;
    /** "Create Downtime" was clicked, in this folder or none. */
    onCreate: (folderId: string | null) => void;
    /** Something was dropped, in this folder or none. True if that's dealt with. */
    onDrop: (event: DragEvent, folderId: string | null) => boolean;
}

const isDowntimeFolder = (folder: Folder): boolean =>
    folder.flags[CONSTANTS.MODULE_ID]?.[CONSTANTS.FLAGS.downtimeFolder] ===
    true;

/** Whether a folder was made in the Downtimes tab. */
export function isDowntimeFolderId(id: string): boolean {
    const folder = game.folders.get(id);
    return !!folder && isDowntimeFolder(folder);
}

/** Add the tab after Foundry's Journal tab. Call during `init`. */
export function registerDowntimeTab(config: DowntimeTabConfig): void {
    const { DocumentDirectory } = foundry.applications.sidebar;

    class DowntimeDirectory extends DocumentDirectory {
        static DEFAULT_OPTIONS = {
            collection: "JournalEntry",
            renderUpdateKeys: [
                "name",
                "img",
                "ownership",
                "sort",
                "folder",
                "flags",
            ],
        };

        static tabName = TAB;

        override get title() {
            return localize("downtime-dnd5e.Sidebar.Title");
        }

        override _canRender(options: object): false | void {
            if (!game.user.isGM) return false;
            return super._canRender(options);
        }

        override async _prepareContext(options: object): Promise<object> {
            return {
                ...(await super._prepareContext(options)),
                // Foundry's "create" button takes its text from this name.
                documentName: "DowntimeDnd5e",
                sidebarIcon: DOWNTIME_ICON,
            };
        }

        override async _prepareHeaderContext(
            context: Foundry.latest.DirectoryHeaderContext,
            options: object,
        ): Promise<void> {
            await super._prepareHeaderContext(context, options);
            context.searchMode.placeholder = localize(
                "downtime-dnd5e.Sidebar.Search",
            );
        }

        override async _prepareDirectoryContext(
            context: { tree: FolderNode<JournalDocument, Folder> },
            options: object,
        ): Promise<void> {
            await super._prepareDirectoryContext(context, options);
            context.tree = filterTree(
                context.tree,
                (entry) => isSavedDowntime(entry.flags),
                isDowntimeFolder,
            );
        }

        override async _onRender(
            context: object,
            options: object,
        ): Promise<void> {
            await super._onRender(context, options);
            config.onRender(this.element);
        }

        override _onCreateEntry(event: Event, target: HTMLElement): void {
            event.stopPropagation();
            config.onCreate(folderAt(target));
        }

        override _onCreateFolder(event: Event, target: HTMLElement): void {
            event.stopPropagation();
            void createFolder(folderAt(target));
        }

        override _onDrop(event: DragEvent): unknown {
            const target = event.target as HTMLElement;
            if (config.onDrop(event, folderAt(target))) return undefined;
            return super._onDrop(event);
        }

        override async _handleDroppedEntry(
            target: HTMLElement | null,
            data: { uuid?: string },
        ): Promise<unknown> {
            const entry = data.uuid ? await fromUuid(data.uuid) : null;
            if (!entry || !isSavedDowntime(entry.flags)) {
                notifyWarn(localize("downtime-dnd5e.Sidebar.OnlyDowntimes"));
                return undefined;
            }
            return super._handleDroppedEntry(target, data);
        }

        // The copy is a downtime of its own: links to the original don't lead to it.
        override _prepareDuplicateData(entry: JournalDocument) {
            const data = super._prepareDuplicateData(entry);
            const compendiumItem = {
                id: randomId(),
                item: { name: data.name },
            };
            return {
                ...data,
                flags: { [CONSTANTS.MODULE_ID]: { compendiumItem } },
            };
        }
    }
    // Foundry names the hooks it calls after the class; a build would shorten it.
    Object.defineProperty(DowntimeDirectory, "name", {
        value: "DowntimeDirectory",
    });

    CONFIG.ui[TAB] = DowntimeDirectory;
    // The sidebar shows its tabs in this object's order.
    const tabs = CONFIG.ui.sidebar.TABS;
    const names = Object.keys(tabs);
    const after = names.slice(names.indexOf("journal") + 1);
    tabs[TAB] = {
        tooltip: "downtime-dnd5e.Sidebar.Title",
        icon: DOWNTIME_ICON,
        gmOnly: true,
    };
    for (const name of after) {
        const tab = tabs[name]!;
        delete tabs[name];
        tabs[name] = tab;
    }
}

/** The folder a row of the list is, or is in. */
const folderAt = (target: HTMLElement): string | null =>
    target.closest<HTMLElement>(".directory-item.folder")?.dataset.folderId ??
    null;

async function createFolder(parent: string | null): Promise<void> {
    const scope = CONSTANTS.MODULE_ID;
    const key = CONSTANTS.FLAGS.downtimeFolder;
    const folder = await CONFIG.Folder.documentClass.createDialog({
        folder: parent,
        type: "JournalEntry",
        flags: { [scope]: { [key]: true } },
    });
    // In case the folder's window didn't pass the flag on.
    if (folder && !isDowntimeFolder(folder))
        await folder.setFlag(scope, key, true);
}

/** Bring the Downtimes tab to the front. */
export function showDowntimeTab(): void {
    (ui as unknown as Record<string, Foundry.latest.DocumentDirectory>)[
        TAB
    ]?.activate();
}

/**
 * Copy a compendium's journal entry to the world. If its id is taken, Foundry
 * asks whether to replace that one. False if the user cancels then.
 */
export async function importEntry(uuid: string): Promise<boolean> {
    const entry = await fromUuid<JournalDocument>(uuid);
    if (!entry) throw new Error(localize("downtime-dnd5e.Sidebar.Gone"));
    // Its folder is the compendium's.
    const copy = entry.clone({ folder: null }, { keepId: true });
    return !!(await game.journal.importDocument(copy, { dialog: true }));
}
