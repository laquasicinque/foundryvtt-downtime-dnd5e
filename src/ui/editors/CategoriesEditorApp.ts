import { CONSTANTS } from "../../constants";
import { showApplication } from "../../foundry/applications";
import type { CategoryData, StoreRef } from "../../types/data";
import type { DeepPartial } from "../../types/utility";
import {
    type Configuration,
    SvelteApplication,
} from "../../foundry/SvelteApplication";
import CategoriesEditor from "./CategoriesEditor.svelte";

type CategoriesContext = { store: StoreRef; categories: CategoryData[] };

export class CategoriesEditorApp extends SvelteApplication<CategoriesContext> {
    static DEFAULT_OPTIONS = {
        classes: ["downtime-dnd5e-editor"],
        svelte: { component: CategoriesEditor },
        window: {
            title: "downtime-dnd5e.Category.WindowTitle",
            resizable: true,
        },
        position: { width: 480, height: "auto" as const },
    } satisfies DeepPartial<Configuration<CategoriesContext>>;

    constructor(options: DeepPartial<Configuration<CategoriesContext>> = {}) {
        super(options);
    }

    override async _prepareContext() {
        return {
            store: this.options.store as StoreRef,
            categories: this.options.categories as CategoryData[],
        };
    }
}

/** The store's categories editor; brings it to the front if it's already open (keeping unsaved edits). */
export function openCategoriesEditor(
    store: StoreRef,
    categories: CategoryData[],
) {
    const key =
        store.kind === "WORLD" ? "world" : store.actorUuid.replaceAll(".", "-");
    const id = `${CONSTANTS.MODULE_ID}-categories-${key}`;
    showApplication(
        id,
        () =>
            new CategoriesEditorApp({
                id,
                store,
                categories,
            } as never),
    );
}
