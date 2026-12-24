/** Downtimes saved in journal compendiums: reading, saving and adding them. */
import { CONSTANTS } from "../constants";
import type { TrackedItem } from "../domain/TrackedItem";
import {
    createEntries,
    entriesIn,
    updateEntry,
    worldEntriesMatching,
    type SavedEntry,
} from "../foundry/compendiums";
import { localize, localizeText } from "../foundry/i18n";
import { escapeHTML, randomId } from "../foundry/utils";
import { referencedIds } from "../model/rules/refs";
import {
    buildEntry,
    linkedItems,
    isSavedDowntime,
    savedId,
    withNewIds,
    type SavedCategory,
    type SavedDowntime,
} from "../model/storage/compendium";
import { WORLD_STORE } from "../model/storage/stores";
import type { StoreRef, TrackedItemData } from "../types/data";
import { getCategories, getTrackedItems } from "./api";
import { readSaved } from "./documents";
import { dispatch } from "./relay";

export const ENTRY_SHEET = "DowntimeSheet";

export interface LinkedEntry {
    uuid: string;
    item: TrackedItemData;
}

/**
 * The other downtimes a saved one refers to, directly or through each other,
 * that are kept beside it, or in the compendium it was copied from.
 */
export async function linkedEntries(
    entry: SavedEntry,
    item: TrackedItemData,
): Promise<LinkedEntry[]> {
    const found = new Map<string, LinkedEntry>();
    const seen = new Set([item.id]);
    let next = [item];
    while (next.length) {
        const ids = new Set(next.flatMap((from) => [...referencedIds(from)]));
        const unseen = ids.difference(seen);
        if (!unseen.size) break;
        for (const id of unseen) seen.add(id);
        next = [];
        const wanted = (other: { id: string; flags: unknown }) =>
            unseen.has(savedId(other) ?? "");
        const entries = await entriesIn(entry.pack, wanted);
        if (entry.sourcePack)
            entries.push(...(await entriesIn(entry.sourcePack, wanted)));
        for (const { uuid, ...other } of entries) {
            const saved = readSaved({ uuid, ...other });
            // Of copies with the same id, the first.
            if (!saved || found.has(saved.item.id)) continue;
            found.set(saved.item.id, { uuid, item: saved.item });
            next.push(saved.item);
        }
    }
    return [...found.values()];
}

/** The items `item` refers to, in its own store or the world's. */
export async function linkedTo(item: TrackedItem): Promise<TrackedItem[]> {
    const others = await getTrackedItems(item.store);
    if (item.store.kind === "ACTOR")
        others.push(...(await getTrackedItems(WORLD_STORE)));
    const byId = new Map<string, TrackedItem>();
    // An item in the item's own store goes before the world's with the same id.
    for (const other of others)
        if (!byId.has(other.id)) byId.set(other.id, other);
    return linkedItems(
        item.toJSON(),
        [...byId.values()].map((other) => other.toJSON()),
    ).map(({ id }) => byId.get(id)!);
}

const entryFor = (item: TrackedItemData, category: SavedCategory | null) =>
    buildEntry(item, {
        category,
        descriptionTitle: localize("DOCUMENT.FIELDS.description.label"),
        sheetClass: `${CONSTANTS.MODULE_ID}.${ENTRY_SHEET}`,
        escapeHTML,
    });

/** Save changes to a downtime kept in the world's journal. */
export function updateSaved(
    entry: SavedEntry,
    item: TrackedItemData,
    category: SavedCategory | null,
): Promise<void> {
    return updateEntry(entry.uuid, entryFor(item, category));
}

/** Create a downtime in the world's journal, in this folder or none. */
export function createSaved(
    item: TrackedItemData,
    category: SavedCategory | null,
    folderId: string | null,
): Promise<void> {
    return createEntries(null, [
        { ...entryFor(item, category), folder: folderId },
    ]);
}

/** The downtimes saved in the world's journal. */
export function worldDowntimes(): SavedDowntime[] {
    return worldEntriesMatching(({ flags }) => isSavedDowntime(flags))
        .map(readSaved)
        .filter((saved) => saved !== null);
}

/** GM: save the setup of `items`, one journal entry each, to a compendium or a folder of the world's. */
export async function saveSetup(
    items: readonly TrackedItem[],
    { packId, folderId }: { packId: string | null; folderId: string | null },
): Promise<void> {
    const categories = await Promise.all(
        items.map(async (item) => {
            if (!item.categoryId) return null;
            const all = await getCategories(item.store);
            const category = all.find(({ id }) => id === item.categoryId);
            if (!category) return null;
            const { name, description } = category.toJSON();
            return { name, description };
        }),
    );
    const saved = withNewIds(
        items.map((item) => item.toJSON()),
        randomId,
    );
    await createEntries(
        packId,
        saved.map((item, index) => ({
            ...entryFor(item, categories[index]!),
            folder: folderId,
        })),
    );
}

/** Add the downtimes saved in these entries to a store; how many were added. */
export async function addFromCompendium(
    store: StoreRef,
    uuids: string[],
): Promise<number> {
    const result = await dispatch({
        type: "ADD_FROM_COMPENDIUM",
        store,
        uuids,
    });
    if (!result.ok) throw new Error(localizeText(result.error.message));
    return result.imported ?? 0;
}
