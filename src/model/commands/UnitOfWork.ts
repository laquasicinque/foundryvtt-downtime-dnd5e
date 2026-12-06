import { nextSeq } from "../rules/derive";
import type {
    CategoryData,
    Contributor,
    EventBaseData,
    HistoryEventData,
    Id,
    ItemLocation,
    StoreRef,
    TrackedItemData,
} from "../../types/data";
import { storeKey } from "../storage/stores";
import { CommandError, localized } from "./CommandError";
import type { LoadedStore, StoreBackend } from "../../types/commands";

/** A unit of work's changes at one point (see `UnitOfWork.checkpoint`). */
export type UnitCheckpoint = ReadonlyMap<
    string,
    Pick<
        LoadedStore,
        "items" | "order" | "categories" | "orderChanged" | "categoriesChanged"
    >
>;

/**
 * Loads stores lazily, collects every change made by one command (including
 * chained effects on other items/stores), and commits them together.
 * Items are immutable: every change replaces the item object.
 */
export class UnitOfWork {
    readonly #stores = new Map<string, LoadedStore>();
    /** Stores that lose data in this unit (see `commitLast`). */
    readonly #losing = new Set<string>();
    private readonly backend: StoreBackend;

    constructor(backend: StoreBackend) {
        this.backend = backend;
    }

    async store(ref: StoreRef): Promise<LoadedStore> {
        const key = storeKey(ref);
        const cached = this.#stores.get(key);
        if (cached) return cached;
        const snapshot = await this.backend.load(ref);
        if (!snapshot)
            throw new CommandError(
                "NOT_FOUND",
                localized("downtime-dnd5e.Error.StoreNotFound", { store: key }),
            );
        const loaded: LoadedStore = {
            ref,
            original: new Map(snapshot.items.map((item) => [item.id, item])),
            items: new Map(snapshot.items.map((item) => [item.id, item])),
            order: [...snapshot.order],
            categories: [...snapshot.categories],
            readOnly: snapshot.readOnly ?? null,
            orderChanged: false,
            categoriesChanged: false,
        };
        this.#stores.set(key, loaded);
        return loaded;
    }

    async items(ref: StoreRef): Promise<TrackedItemData[]> {
        const store = await this.store(ref);
        return [...store.items.values()].filter(
            (item): item is TrackedItemData => item !== null,
        );
    }

    /** Like `items`, but a missing store is an empty list rather than an error. */
    async itemsIfExists(ref: StoreRef): Promise<TrackedItemData[] | null> {
        try {
            return await this.items(ref);
        } catch (error) {
            if (error instanceof CommandError && error.code === "NOT_FOUND")
                return null;
            throw error;
        }
    }

    async find(location: ItemLocation): Promise<TrackedItemData | null> {
        try {
            const store = await this.store(location.store);
            return store.items.get(location.itemId) ?? null;
        } catch {
            return null;
        }
    }

    async get(location: ItemLocation): Promise<TrackedItemData> {
        const item = await this.find(location);
        if (!item)
            throw new CommandError(
                "NOT_FOUND",
                localized("downtime-dnd5e.Error.ItemNotFound", {
                    id: location.itemId,
                }),
            );
        return item;
    }

    /** A store about to be changed: refused before anything else happens if it's read-only. */
    private async writable(ref: StoreRef): Promise<LoadedStore> {
        const store = await this.store(ref);
        if (store.readOnly) throw new CommandError("LOCKED", store.readOnly);
        return store;
    }

    async put(ref: StoreRef, item: TrackedItemData): Promise<void> {
        const store = await this.writable(ref);
        const isNew = !store.items.get(item.id);
        store.items.set(item.id, item);
        if (isNew && !store.order.includes(item.id)) {
            store.order.push(item.id);
            store.orderChanged = true;
        }
    }

    async remove(location: ItemLocation): Promise<void> {
        const store = await this.writable(location.store);
        store.items.set(location.itemId, null);
        const index = store.order.indexOf(location.itemId);
        if (index >= 0) {
            store.order.splice(index, 1);
            store.orderChanged = true;
        }
    }

    async setOrder(ref: StoreRef, order: Id[]): Promise<void> {
        const store = await this.writable(ref);
        store.order = [...order];
        store.orderChanged = true;
    }

    async setCategories(
        ref: StoreRef,
        categories: CategoryData[],
    ): Promise<void> {
        const store = await this.writable(ref);
        store.categories = [...categories];
        store.categoriesChanged = true;
    }

    /**
     * The changes so far, to go back to with `restore` (a milestone action
     * that fails part-way leaves nothing behind).
     */
    checkpoint(): UnitCheckpoint {
        return new Map(
            Array.from(this.#stores, ([key, store]) => [
                key,
                {
                    items: new Map(store.items),
                    order: [...store.order],
                    categories: [...store.categories],
                    orderChanged: store.orderChanged,
                    categoriesChanged: store.categoriesChanged,
                },
            ]),
        );
    }

    /** Undo every change made since `checkpoint`. */
    restore(checkpoint: UnitCheckpoint): void {
        // (Deleting the entry being visited is safe in a Map's loop.)
        for (const [key, store] of this.#stores) {
            const saved = checkpoint.get(key);
            // Loaded since: loaded again, unchanged, when next needed.
            if (!saved) this.#stores.delete(key);
            else
                Object.assign(store, {
                    items: new Map(saved.items),
                    order: [...saved.order],
                    categories: [...saved.categories],
                    orderChanged: saved.orderChanged,
                    categoriesChanged: saved.categoriesChanged,
                });
        }
    }

    /**
     * Mark a store as losing data in this unit (e.g. the source of a moved
     * method), so it's written after the stores that gain it.
     */
    commitLast(ref: StoreRef): void {
        this.#losing.add(storeKey(ref));
    }

    async categories(ref: StoreRef): Promise<CategoryData[]> {
        return (await this.store(ref)).categories;
    }

    /** Append an event, assigning the next seq. Returns the stored event. */
    async append<E extends HistoryEventData>(
        location: ItemLocation,
        event: Omit<E, "seq">,
    ): Promise<E> {
        const item = await this.get(location);
        // Ids derived from a command id could repeat one already there; never overwrite an event.
        if (item.history.some((e) => e.id === event.id))
            throw new CommandError(
                "INVALID",
                localized("downtime-dnd5e.Error.EventIdTaken", {
                    id: event.id,
                }),
            );
        const stored = { ...event, seq: nextSeq(item) } as E;
        await this.put(location.store, {
            ...item,
            history: [...item.history, stored],
        });
        return stored;
    }

    /** Items changed so far, for the command result. */
    changed(): ItemLocation[] {
        const changed: ItemLocation[] = [];
        for (const store of this.#stores.values()) {
            for (const [itemId, item] of store.items) {
                if (item !== (store.original.get(itemId) ?? null))
                    changed.push({ store: store.ref, itemId });
            }
        }
        return changed;
    }

    /**
     * Writes each changed store in turn; there's no rollback across stores.
     * Stores that remove items (or were marked with `commitLast`) go last, so
     * a failed write part-way through a move leaves a copy behind rather
     * than losing the items.
     */
    async commit(): Promise<void> {
        const commits = [];
        for (const store of this.#stores.values()) {
            const items: {
                before: TrackedItemData | null;
                after: TrackedItemData | null;
            }[] = [];
            for (const [itemId, item] of store.items) {
                const before = store.original.get(itemId) ?? null;
                if (item !== before) items.push({ before, after: item });
            }
            if (
                items.length === 0 &&
                !store.orderChanged &&
                !store.categoriesChanged
            )
                continue;
            commits.push({
                ref: store.ref,
                removes:
                    items.some((i) => i.after === null) ||
                    this.#losing.has(storeKey(store.ref)),
                commit: {
                    items,
                    order: store.orderChanged ? store.order : null,
                    categories: store.categoriesChanged
                        ? store.categories
                        : null,
                },
            });
        }
        commits.sort((a, b) => Number(a.removes) - Number(b.removes));
        for (const { ref, commit } of commits)
            await this.backend.commit(ref, commit);
    }
}

export function eventBase(
    id: Id,
    timestamp: number,
    contributor: Contributor,
    note: string | null = null,
): Omit<EventBaseData, "seq"> {
    return { id, timestamp, contributor, dismissed: false, note };
}
