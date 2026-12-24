import { localize } from "../../foundry/i18n";
import { CONSTANTS } from "../../constants";
import type { TrackedItem } from "../../domain/TrackedItem";
import type { Id, StoreRef } from "../../types/data";
import type { DeepPartial } from "../../types/utility";
import {
    type Configuration,
    SvelteApplication,
} from "../../foundry/SvelteApplication";
import { showApplication } from "../../foundry/applications";
import { randomId } from "../../foundry/utils";
import ItemEditor from "./ItemEditor.svelte";
import type { SavedDowntimeSource } from "./savedSource";

type ItemEditorContext = {
    /** null: a new item for `store`. */
    item: TrackedItem | null;
    store: StoreRef;
    categoryId: Id | null;
    /** Instead of an item: a downtime kept in a journal entry. */
    saved?: SavedDowntimeSource;
};

/** GM editor for one tracked item, new or existing: the essentials, then a section for each thing to opt into. */
export class ItemEditorApp extends SvelteApplication<ItemEditorContext> {
    static DEFAULT_OPTIONS = {
        classes: ["downtime-dnd5e-editor"],
        svelte: { component: ItemEditor },
        window: { title: "downtime-dnd5e.Item.EditTitle", resizable: true },
        position: { width: 660, height: 720 },
    } satisfies DeepPartial<Configuration<ItemEditorContext>>;

    constructor(options: DeepPartial<Configuration<ItemEditorContext>> = {}) {
        super(options);
    }

    get item(): TrackedItem | null {
        return (this.options.item as TrackedItem | null) ?? null;
    }

    override get title() {
        return this.item
            ? localize("downtime-dnd5e.Item.EditNamed", {
                  item: this.item.name,
              })
            : localize("downtime-dnd5e.Item.NewTitle");
    }

    override async _prepareContext() {
        return {
            item: this.item,
            store: (this.item?.store ?? this.options.store) as StoreRef,
            categoryId: (this.options.categoryId as Id | null) ?? null,
            saved: this.options.saved as SavedDowntimeSource | undefined,
        };
    }
}

/** The editor for `item`; brings it to the front if it's already open (keeping unsaved edits). */
export function openTrackedItemEditor(item: TrackedItem) {
    const key =
        item.store.kind === "WORLD"
            ? "world"
            : item.store.actorUuid.replaceAll(".", "-");
    const id = `${CONSTANTS.MODULE_ID}-item-editor-${key}-${item.id}`;
    showApplication(
        id,
        () =>
            new ItemEditorApp({
                id,
                item,
                store: item.store,
                categoryId: null,
            } as never),
    );
}

/** The form for a new item in `store`; nothing is created until it's saved. */
export function openNewTrackedItemEditor(
    store: StoreRef,
    categoryId: Id | null = null,
) {
    void new ItemEditorApp({
        id: `${CONSTANTS.MODULE_ID}-item-editor-new-${randomId()}`,
        item: null,
        store,
        categoryId,
    } as never).render({ force: true });
}

/** The form for a new downtime in the sidebar's Downtimes tab; nothing is created until it's saved. */
export function openNewSavedDowntime(saved: SavedDowntimeSource) {
    void new ItemEditorApp({
        id: `${CONSTANTS.MODULE_ID}-item-editor-new-${randomId()}`,
        item: null,
        store: { kind: "ACTOR", actorUuid: "" },
        categoryId: null,
        saved,
    } as never).render({ force: true });
}
