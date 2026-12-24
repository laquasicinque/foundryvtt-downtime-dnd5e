/**
 * Compendiums in the UI: the window a saved downtime opens in, dropping
 * downtimes on a compendium to save them, and adding saved ones to a store.
 * (How lists show them: compendiumLists.)
 */
import type { TrackedItem } from "../domain/TrackedItem";
import {
    entryByUuid,
    registerEntrySheet,
    shownJournalCompendium,
    unlockedJournalCompendiums,
    type JournalCompendium,
} from "../foundry/compendiums";
import { pickMany, pickOne } from "../foundry/dialogs";
import { onHook } from "../foundry/hooks";
import { localize } from "../foundry/i18n";
import { notifyInfo, notifyWarn } from "../foundry/notifications";
import { isGM } from "../foundry/users";
import { needsThisWorld } from "../model/storage/compendium";
import { getTrackedItem } from "../runtime/api";
import {
    addFromCompendium,
    ENTRY_SHEET,
    linkedEntries,
    linkedTo,
    saveSetup,
} from "../runtime/compendium";
import { readSaved } from "../runtime/documents";
import type { StoreRef } from "../types/data";
import { guarded } from "./actions";
import { registerDowntimeLists } from "./compendiumLists";
import { isDragging, readDrag } from "./dnd";
import SavedDowntime from "./editors/SavedDowntime.svelte";

export function registerCompendiumUI(): void {
    registerEntrySheet({
        name: ENTRY_SHEET,
        label: localize("downtime-dnd5e.Compendium.SheetLabel"),
        classes: ["downtime-dnd5e-editor"],
        position: { width: 660, height: 720 },
        component: SavedDowntime,
    });

    registerDowntimeLists();

    const listening = new WeakSet<HTMLElement>();
    onHook("renderCompendium", (app, element) => {
        // The hook runs on every render, of the same element.
        if (!isGM() || listening.has(element) || !shownJournalCompendium(app))
            return;
        listening.add(element);
        // Capturing: Foundry's own drop handler doesn't know this drag.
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
        element.addEventListener(
            "drop",
            (event) => {
                const payload = readDrag(event, "item");
                const compendium = shownJournalCompendium(app);
                if (!payload || !compendium) return;
                event.preventDefault();
                event.stopPropagation();
                void saveDropped(payload, compendium);
            },
            true,
        );
    });
}

async function saveDropped(
    payload: { store: StoreRef; itemId: string },
    compendium: JournalCompendium,
) {
    const item = await getTrackedItem(payload.store, payload.itemId);
    if (item) await saveTo(item, compendium);
}

/** GM: save an item's setup to a journal compendium picked from those not locked. */
export async function saveItemToCompendium(item: TrackedItem) {
    const compendiums = unlockedJournalCompendiums();
    if (!compendiums.length) {
        notifyWarn(localize("downtime-dnd5e.Compendium.NoneUnlocked"));
        return;
    }
    const compendium = await pickOne(
        localize("downtime-dnd5e.Compendium.SaveTitle", { item: item.name }),
        compendiums.map((value) => ({ label: value.label, value })),
        { always: true },
    );
    if (compendium) await saveTo(item, compendium);
}

/** GM: save an item's setup to the sidebar's Downtimes tab; false if cancelled or it failed. */
export async function saveItemToWorld(
    item: TrackedItem,
    folderId: string | null = null,
): Promise<boolean> {
    let done = false;
    await guarded(item.name, async () => {
        const items = await withLinked(
            item,
            localize("downtime-dnd5e.Sidebar.SaveTitle", { item: item.name }),
        );
        if (!items) return;
        await saveSetup(items, { packId: null, folderId });
        done = true;
    });
    return done;
}

/** `item` and those it refers to that the user picks; null if cancelled. */
async function withLinked(
    item: TrackedItem,
    title: string,
): Promise<TrackedItem[] | null> {
    const linked = await linkedTo(item);
    if (!linked.length) return [item];
    const included = await pickMany(
        title,
        localize("downtime-dnd5e.Compendium.SaveLinked"),
        linked.map((value) => ({ label: value.name, value })),
    );
    return included && [item, ...included];
}

async function saveTo(item: TrackedItem, compendium: JournalCompendium) {
    if (compendium.locked) {
        notifyWarn(
            localize("downtime-dnd5e.Compendium.Locked", {
                compendium: compendium.label,
            }),
        );
        return;
    }
    await guarded(item.name, async () => {
        const items = await withLinked(
            item,
            localize("downtime-dnd5e.Compendium.SaveTitle", {
                item: item.name,
            }),
        );
        if (!items) return;
        await saveSetup(items, { packId: compendium.id, folderId: null });
        notifyInfo(
            localize("downtime-dnd5e.Compendium.Saved", {
                count: items.length,
                compendium: compendium.label,
            }),
        );
        if (needsThisWorld(items.map((saved) => saved.toJSON())))
            notifyWarn(localize("downtime-dnd5e.Compendium.NeedsThisWorld"));
    });
}

/** Add the downtime saved in a journal entry to a store, offering those it refers to as well. */
export async function dropSavedDowntime(store: StoreRef, uuid: string) {
    const entry = await entryByUuid(uuid);
    if (!entry) return;
    await guarded(entry.name, async () => {
        const saved = readSaved(entry);
        if (!saved)
            throw new Error(localize("downtime-dnd5e.Compendium.Unreadable"));
        const linked = await linkedEntries(entry, saved.item);
        const included = linked.length
            ? await pickMany(
                  localize("downtime-dnd5e.Compendium.AddTitle", {
                      item: entry.name,
                  }),
                  localize("downtime-dnd5e.Compendium.AddLinked"),
                  linked.map(({ uuid: value, item }) => ({
                      label: item.name,
                      value,
                  })),
              )
            : [];
        if (!included) return;
        const count = await addFromCompendium(store, [entry.uuid, ...included]);
        notifyInfo(localize("downtime-dnd5e.Compendium.Added", { count }));
    });
}
