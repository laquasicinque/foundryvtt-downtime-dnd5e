/** Downtimes kept in journal entries, as the item editor shows and edits them. */
import type { SavedEntry } from "../../foundry/compendiums";
import { localize } from "../../foundry/i18n";
import { randomId } from "../../foundry/utils";
import type {
    SavedCategory,
    SavedDowntime,
} from "../../model/storage/compendium";
import { WORLD_STORE } from "../../model/storage/stores";
import { getCategories } from "../../runtime/api";
import {
    createSaved,
    linkedEntries,
    updateSaved,
    worldDowntimes,
} from "../../runtime/compendium";
import type { CategoryData, TrackedItemData } from "../../types/data";

export interface SavedDowntimeSource {
    /** Its category is one of `categories`. None: a new downtime. */
    item?: TrackedItemData;
    categories: CategoryData[];
    /** The other downtimes it can refer to. */
    linked: TrackedItemData[];
    /** Where it's kept and what can be done with it, shown at the top. */
    notice: string;
    /** Save the edited downtime. Without it, the editor is read-only. */
    save?: (item: TrackedItemData) => Promise<void>;
}

/** These categories with ids, one of each name. */
function withIds(categories: (SavedCategory | null)[]): CategoryData[] {
    const byName = new Map<string, CategoryData>();
    for (const category of categories)
        if (category && !byName.has(category.name))
            byName.set(category.name, { id: randomId(), ...category });
    return [...byName.values()];
}

const chosen = (
    categories: CategoryData[],
    { categoryId }: TrackedItemData,
): SavedCategory | null => {
    const category = categories.find(({ id }) => id === categoryId);
    return category
        ? { name: category.name, description: category.description }
        : null;
};

/** What a downtime in the world can use: the categories and downtimes already there. */
async function choices(own: SavedCategory | null) {
    const others = worldDowntimes();
    const world = (await getCategories(WORLD_STORE)).map((c) => c.toJSON());
    return {
        others: others.map(({ item }) => item),
        categories: withIds([
            own,
            ...world.map(({ name, description }) => ({ name, description })),
            ...others.map(({ category }) => category),
        ]),
    };
}

/** A new downtime for the Downtimes tab, in this folder or none. */
export async function newDowntime(
    folderId: string | null,
): Promise<SavedDowntimeSource> {
    const { others, categories } = await choices(null);
    return {
        categories,
        linked: others,
        notice: localize("downtime-dnd5e.Compendium.InJournal"),
        save: (item) => createSaved(item, chosen(categories, item), folderId),
    };
}

/** The downtime saved in `entry`; read-only unless the user can edit it. */
export async function savedDowntime(
    entry: SavedEntry,
    { item, category }: SavedDowntime,
): Promise<SavedDowntimeSource> {
    const found = await linkedEntries(entry, item);
    const linked = found.map((other) => other.item);
    const own = withIds([category]);
    if (!entry.editable)
        return {
            item: { ...item, categoryId: own[0]?.id ?? null },
            categories: own,
            linked,
            notice: localize(
                entry.pack
                    ? "downtime-dnd5e.Compendium.ReadOnly"
                    : "downtime-dnd5e.Compendium.NotYours",
            ),
        };
    const { others, categories } = await choices(category);
    const known = new Set([item.id, ...linked.map(({ id }) => id)]);
    return {
        item: { ...item, categoryId: category ? categories[0]!.id : null },
        categories,
        linked: [...linked, ...others.filter(({ id }) => !known.has(id))],
        notice: localize("downtime-dnd5e.Compendium.InJournal"),
        save: (next) => updateSaved(entry, next, chosen(categories, next)),
    };
}
