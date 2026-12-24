/** Journal entries that hold a downtime, in compendiums or the world: reading, creating and updating them, their window and how lists show them. */
import type { Component } from "svelte";
import { CONSTANTS } from "../constants";
import {
    isSavedDowntime,
    planPages,
    type EntryData,
} from "../model/storage/compendium";
import {
    createEmbedded,
    deleteEmbedded,
    modifiedTime,
    replaceInUpdate,
    updateDocument,
    updateEmbedded,
} from "./documents";
import { localize } from "./i18n";
import { mountInFrame, type MountedComponent } from "./SvelteApplication";
import type { PredicateOf } from "../types/utility";
import { Iter } from "it-al";

type JournalDocument = Foundry.latest.JournalEntry;
type PageEntryBase = { id: string; flags: unknown };

export interface SavedEntry {
    readonly id: string;
    readonly uuid: string;
    readonly name: string;
    readonly pack: string | null;
    readonly sourcePack: string | null;
    readonly flags: unknown;
    readonly pages: PageEntryBase[];
    readonly modifiedTime: number;
    readonly editable: boolean;
}

const packOf = (uuid: string | null | undefined): string | null =>
    /** Compendium uuids follow the pattern of Compendium.[scope].[name].JournalEntry.[id] */
    uuid?.match(/^Compendium\.(?<pack>[^.]+\.[^.]+)/)?.groups?.pack ?? null;

const savedEntry = (entry: JournalDocument): SavedEntry => ({
    id: entry.id,
    uuid: entry.uuid,
    name: entry.name,
    pack: entry.pack,
    sourcePack: entry.pack ? null : packOf(entry._stats.compendiumSource),
    flags: entry.flags,
    pages: Array.from(entry.pages, ({ id, flags }) => ({ id, flags })),
    modifiedTime: modifiedTime(entry),
    editable: !entry.pack && entry.isOwner,
});

export async function entryByUuid(uuid: string): Promise<SavedEntry | null> {
    try {
        const doc = await fromUuid<JournalDocument>(uuid);
        return doc?.documentName === "JournalEntry" ? savedEntry(doc) : null;
    } catch {
        return null;
    }
}

export const worldEntriesMatching = (
    test: PredicateOf<PageEntryBase>,
): SavedEntry[] => game.journal.contents.filter(test).map(savedEntry);

/** The journal entries in a compendium, or the world (null), that pass a given predicate. */
export async function entriesIn(
    packId: string | null,
    test: PredicateOf<PageEntryBase>,
): Promise<SavedEntry[]> {
    if (!packId) return worldEntriesMatching(test);
    const index = (await game.packs.get(packId)?.getIndex()) ?? [];
    const found = await Promise.all(
        Iter.from(index)
            .filter(({ _id, flags }) => test({ id: _id, flags }))
            .map(({ uuid }) => entryByUuid(uuid)),
    );
    return found.filter((other) => other != null);
}

export function isReadOnly(packId: string, forUserId: string): boolean {
    const pack = game.packs.get(packId);
    const user = game.users.get(forUserId);
    return (
        !!pack &&
        !!user &&
        pack.testUserPermission(user, "OBSERVER") &&
        !pack.testUserPermission(user, "OWNER")
    );
}

export interface JournalCompendium {
    id: string;
    label: string;
    locked: boolean;
}

const journalCompendium = (
    pack: Foundry.latest.CompendiumCollection,
): JournalCompendium => ({
    id: pack.collection,
    label: pack.title,
    locked: pack.locked,
});

/**
 * List all unlocked compendiums with world ones first
 */
export function unlockedJournalCompendiums(): JournalCompendium[] {
    return Iter.from(game.packs.contents)
        .filter((pack) => pack.documentName === "JournalEntry" && !pack.locked)
        .partition((pack) => pack.metadata.packageType === "world")
        .flat()
        .map(journalCompendium);
}

export function shownJournalCompendium(app: unknown): JournalCompendium | null {
    const { collection } = app as {
        collection?: Foundry.latest.CompendiumCollection;
    };
    return collection?.documentName === "JournalEntry"
        ? journalCompendium(collection)
        : null;
}

export async function createEntries(
    packId: string | null,
    entries: object[],
): Promise<void> {
    const created = await foundry.documents.JournalEntry.createDocuments(
        entries,
        { keepId: true, ...(packId && { pack: packId }) },
    );
    if (created.length < entries.length)
        throw new Error(localize("downtime-dnd5e.Journal.NotCreated"));
}

/**
 * Change a world entry to `next`. Its pages are added and updated first and
 * removed last, so it can still be read if one of the steps fails.
 */
export async function updateEntry(
    uuid: string,
    next: EntryData,
): Promise<void> {
    const doc = await fromUuid<JournalDocument>(uuid);
    if (!doc) throw new Error(localize("downtime-dnd5e.Compendium.EntryGone"));
    const scope = CONSTANTS.MODULE_ID;
    const withFlag = (
        update: Record<string, unknown>,
        flags: EntryData["flags"],
        key: string,
    ) => {
        const value = flags[scope]?.[key];
        if (value) replaceInUpdate(update, `flags.${scope}.${key}`, value);
        return update;
    };
    const { create, update, remove } = planPages(
        savedEntry(doc).pages,
        next.pages,
    );
    const steps = [
        async () =>
            (await createEmbedded(doc, "JournalEntryPage", create)).length ===
            create.length,
        () =>
            updateEmbedded(
                doc,
                "JournalEntryPage",
                update.map(({ id, page: { flags, ...page } }) =>
                    withFlag(
                        { _id: id, ...page },
                        flags,
                        CONSTANTS.FLAGS.compendiumMethod,
                    ),
                ),
            ),
        () =>
            updateDocument(
                doc,
                withFlag(
                    { name: next.name },
                    next.flags,
                    CONSTANTS.FLAGS.compendiumItem,
                ),
            ),
        () => deleteEmbedded(doc, "JournalEntryPage", remove),
    ];
    for (const step of steps)
        if (!(await step()))
            throw new Error(localize("downtime-dnd5e.Compendium.NotSaved"));
}

// ── Lists ───────────────────────────────────────────────────────────────────

/** Have compendium indexes carry these fields of their journal entries. Call during `init`. */
export function indexEntryFields(fields: string[]): void {
    CONFIG.JournalEntry.compendiumIndexFields.push(...fields);
}

/** The flags of an entry listed in a compendium's window, or in the sidebar (`app` null). */
export function listedFlags(app: unknown, id: string): unknown {
    if (app === null) return game.journal.get(id)?.flags;
    const { collection } = app as {
        collection: Foundry.latest.CompendiumCollection;
    };
    return collection.index.get(id)?.flags;
}

/**
 * The flags of every entry in a journal compendium the user can open; none
 * for others. Foundry loads the fields of `indexEntryFields` only when asked.
 */
export async function compendiumFlags(packId: string): Promise<unknown[]> {
    const pack = game.packs.get(packId);
    if (pack?.documentName !== "JournalEntry" || !pack.visible) return [];
    try {
        return Array.from(await pack.getIndex(), ({ flags }) => flags);
    } catch (error) {
        // The list then stays as Foundry drew it.
        console.warn(CONSTANTS.MODULE_ID, error);
        return [];
    }
}

/**
 * The name and compendium of a downtime saved in a journal entry, without
 * loading it; null for anything else. A compendium's is known once its list
 * has been shown.
 */
export function savedFlagsSync(
    uuid: string,
): { name: string; pack: string | null } | null {
    const entry = fromUuidSync(uuid);
    if (!entry || !isSavedDowntime(entry.flags)) return null;
    return { name: entry.name ?? "", pack: packOf(uuid) };
}

export interface EntrySheet {
    /** With the module's id, what an entry's `flags.core.sheetClass` names. */
    name: string;
    label: string;
    classes: string[];
    position: { width: number; height: number };
    /** Mounted with `entry` (a SavedEntry) and `sheet` (the window). */
    component: Component<any>;
}

/** Register a window for the journal entries that ask for it by name. Call during `init`. */
export function registerEntrySheet(config: EntrySheet): void {
    const { DocumentSheetV2 } = foundry.applications.api;
    class Sheet extends DocumentSheetV2 {
        static DEFAULT_OPTIONS = {
            tag: "div",
            classes: config.classes,
            canImport: false,
            sheetConfig: false,
            ownershipConfig: false,
            window: { resizable: true },
            position: config.position,
        };

        #component: MountedComponent | null = null;

        override get title() {
            return this.document.name;
        }

        override async close(
            options: Foundry.latest.ApplicationClosingOptions = {},
        ): Promise<this> {
            this.#component?.unmount();
            this.#component = null;
            return super.close({ ...options, animate: false });
        }

        override async _renderHTML(): Promise<string> {
            return "";
        }

        override _replaceHTML(): void {}

        // Foundry would disable every button, the ones that unfold sections included.
        override _toggleDisabled(): void {}

        override async _renderFrame(
            options: Foundry.latest.ApplicationRenderOptions,
        ): Promise<HTMLElement> {
            const frame = await super._renderFrame(options);
            this.#component = mountInFrame(this, frame, config.component, {
                entry: savedEntry(this.document as JournalDocument),
                sheet: this,
            });
            return frame;
        }
    }
    // Entries store the class's name; a build would shorten it.
    Object.defineProperty(Sheet, "name", { value: config.name });
    foundry.applications.apps.DocumentSheetConfig.registerSheet(
        foundry.documents.JournalEntry,
        CONSTANTS.MODULE_ID,
        Sheet,
        { label: config.label, canBeDefault: false, canConfigure: false },
    );
}
