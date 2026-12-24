/**
 * The sidebar for a GM: saved downtimes have a tab of their own, and aren't
 * listed in the Journal tab. One dropped there can be imported to the other.
 */
import { dragEventDocument } from "../foundry/applications";
import { listedFlags, savedFlagsSync } from "../foundry/compendiums";
import { confirm } from "../foundry/dialogs";
import {
    importEntry,
    isDowntimeFolderId,
    registerDowntimeTab,
    showDowntimeTab,
} from "../foundry/downtimeDirectory";
import { onHook } from "../foundry/hooks";
import { localize } from "../foundry/i18n";
import { notifyInfo } from "../foundry/notifications";
import { isGM } from "../foundry/users";
import { escapeHTML } from "../foundry/utils";
import { isSavedDowntime } from "../model/storage/compendium";
import { getTrackedItem } from "../runtime/api";
import { guarded } from "./actions";
import { saveItemToWorld } from "./compendium";
import { showEntries } from "./compendiumLists";
import { isDragging, readDrag, type ItemDragPayload } from "./dnd";

export function registerDowntimeSidebar(): void {
    registerDowntimeTab({
        onRender: (element) =>
            showEntries(element, (id) => listedFlags(null, id)),
        onCreate: (folderId) => void createDowntime(folderId),
        onDrop: (event, folderId) => {
            const payload = readDrag(event, "item");
            if (!payload) return false;
            event.preventDefault();
            void saveDragged(payload, folderId);
            return true;
        },
    });

    const listening = new WeakSet<HTMLElement>();
    onHook("renderJournalDirectory", (_app, element) => {
        // Players have no Downtimes tab: any shared with them stay here.
        if (!isGM()) return;
        hideDowntimes(element);
        if (listening.has(element)) return;
        listening.add(element);
        element.addEventListener(
            "dragover",
            (event) => {
                if (!isDragging(event, "item")) return;
                event.preventDefault();
                event.stopPropagation();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
            },
            true,
        );
        // Capturing, to come before Foundry's own import.
        element.addEventListener("drop", dropOnJournal, true);
    });
}

/** Take the downtimes out of the Journal tab, and the folders with nothing else in them. */
function hideDowntimes(list: HTMLElement) {
    const emptied = new Set<Element | null | undefined>();
    const remove = (row: HTMLElement) => {
        emptied.add(row.parentElement?.closest(".directory-item.folder"));
        row.remove();
    };
    for (const row of list.querySelectorAll<HTMLElement>(
        ".directory-item[data-entry-id]",
    ))
        if (isSavedDowntime(listedFlags(null, row.dataset.entryId!)))
            remove(row);
    // Inner folders first.
    const folders = [
        ...list.querySelectorAll<HTMLElement>(".directory-item.folder"),
    ].toReversed();
    for (const folder of folders)
        if (
            !folder.querySelector(".directory-item") &&
            (emptied.has(folder) ||
                isDowntimeFolderId(folder.dataset.folderId!))
        )
            remove(folder);
}

function dropOnJournal(event: DragEvent) {
    const payload = readDrag(event, "item");
    const dropped = payload ? null : dragEventDocument(event);
    const saved =
        dropped?.type === "JournalEntry" ? savedFlagsSync(dropped.uuid) : null;
    if (!payload && !saved) return;
    event.preventDefault();
    event.stopPropagation();
    if (payload) void importDragged(payload);
    else if (saved!.pack) void importSaved(dropped!.uuid, saved!.name);
    else notifyInfo(localize("downtime-dnd5e.Sidebar.AlreadyThere"));
}

const askImport = (name: string) =>
    confirm(
        localize("downtime-dnd5e.Sidebar.ImportTitle"),
        `<p>${localize("downtime-dnd5e.Sidebar.ImportText", { item: escapeHTML(name) })}</p>`,
    );

async function importSaved(uuid: string, name: string) {
    await guarded(name, async () => {
        if ((await askImport(name)) && (await importEntry(uuid)))
            showDowntimeTab();
    });
}

async function importDragged(payload: ItemDragPayload) {
    const item = await getTrackedItem(payload.store, payload.itemId);
    if (item && (await askImport(item.name)) && (await saveItemToWorld(item)))
        showDowntimeTab();
}

async function saveDragged(payload: ItemDragPayload, folderId: string | null) {
    const item = await getTrackedItem(payload.store, payload.itemId);
    if (item) await saveItemToWorld(item, folderId);
}

async function createDowntime(folderId: string | null) {
    const [{ openNewSavedDowntime }, { newDowntime }] = await Promise.all([
        import("./editors/ItemEditorApp"),
        import("./editors/savedSource"),
    ]);
    openNewSavedDowntime(await newDowntime(folderId));
}
