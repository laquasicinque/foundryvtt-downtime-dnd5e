/**
 * Headless, reactive view of one store for the UI. Re-reads the
 * store whenever a relevant Foundry document changes; the stores' read cache
 * makes that cheap. Components render from `items` / `categories` / `groups`.
 */
import type { Category } from "../domain/Category";
import {
    tokenUpdateTouchesActor,
    touchesActor,
    touchesJournal,
} from "../foundry/documents";
import { offHook, onHook } from "../foundry/hooks";
import type { TrackedItem } from "../domain/TrackedItem";
import {
    groupByCategory,
    type CategoryGroup,
} from "../model/authoring/editing";
import type { StoreRef } from "../types/data";
import { getCategoriesSync, getTrackedItemsSync } from "../runtime/api";
import { getWorldJournal } from "../runtime/stores";

const ACTOR_HOOKS = [
    "updateActor",
    "updateActorDelta",
    "updateToken",
    // Requirements can depend on the actor's items and effects.
    "createItem",
    "updateItem",
    "deleteItem",
    "createActiveEffect",
    "updateActiveEffect",
    "deleteActiveEffect",
] as const;
const JOURNAL_HOOKS = [
    "createJournalEntry",
    "updateJournalEntry",
    "deleteJournalEntry",
    "createJournalEntryPage",
    "updateJournalEntryPage",
    "deleteJournalEntryPage",
] as const;

/**
 * Run `onChange` whenever a document the store is read from changes: the
 * actor, its token (its actor data, not where it is), items and effects; or
 * the world journal and its pages.
 * Returns the unsubscribe function (use in $effect).
 */
export function watchStore(ref: StoreRef, onChange: () => void): () => void {
    const hooks = ref.kind === "WORLD" ? JOURNAL_HOOKS : ACTOR_HOOKS;
    const isRelevant =
        ref.kind === "WORLD"
            ? worldJournalWatch()
            : (doc: unknown) => touchesActor(doc, ref.actorUuid);
    const ids = hooks.map(
        (hook) =>
            [
                hook,
                onHook(hook, (doc: unknown, changes?: unknown) => {
                    // Token moves and the like don't change its actor.
                    if (
                        hook === "updateToken" &&
                        !tokenUpdateTouchesActor(changes)
                    )
                        return;
                    if (isRelevant(doc)) onChange();
                }),
            ] as const,
    );
    return () => {
        for (const [hook, id] of ids) offHook(hook, id);
    };
}

/**
 * Relevance for the world store. Remembers the journal it last saw, so the
 * journal's deletion, or another one taking over, still counts (afterwards
 * the current journal is a different one, or none).
 */
function worldJournalWatch(): (doc: unknown) => boolean {
    let known = getWorldJournal()?.id ?? null;
    return (doc) => {
        const current = getWorldJournal()?.id ?? null;
        const relevant =
            current !== known ||
            (known !== null && touchesJournal(doc, known)) ||
            (current !== null && touchesJournal(doc, current));
        known = current;
        return relevant;
    };
}

export class StoreState {
    readonly ref: StoreRef;
    #version = $state(0);

    // Synchronous for reactivity: the store's actor has its sheet open, so it's in memory.
    readonly items: TrackedItem[] = $derived.by(() => {
        void this.#version;
        return getTrackedItemsSync(this.ref);
    });

    readonly categories: Category[] = $derived.by(() => {
        void this.#version;
        return getCategoriesSync(this.ref);
    });

    readonly groups: CategoryGroup<TrackedItem>[] = $derived.by(() =>
        groupByCategory(
            this.items,
            this.categories.map((c) => c.data),
        ),
    );

    constructor(ref: StoreRef) {
        this.ref = ref;
    }

    refresh() {
        this.#version++;
    }

    /**
     * Subscribe to document hooks. `onChange` also runs on each relevant change
     * (e.g. to refresh another store whose requirements depend on this one).
     * Returns the unsubscribe function (use in $effect).
     */
    subscribe(onChange?: () => void): () => void {
        return watchStore(this.ref, () => {
            this.refresh();
            onChange?.();
        });
    }
}
