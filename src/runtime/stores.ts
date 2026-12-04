/**
 * Foundry store backends.
 *
 * - Actor store: `flags["downtime-dnd5e"].store` (items keyed by id, history keyed by event id).
 * - World store: a module-owned JournalEntry, one page per tracked item.
 *
 * Reads are cached per document modification time. `readStore` loads a
 * compendium actor first; `readStoreSync` only sees actors already in memory. Writes translate `diffTrackedItem` ops into dotted update paths
 * (deletions through `deleteInUpdate`).
 */
import { CONSTANTS } from "../constants";
import type {
    StoreBackend,
    StoreCommit,
    StoreSnapshot,
} from "../types/commands";
import {
    decodeActorCollection,
    decodeCategories,
    decodeTrackedItems,
    diffTrackedItem,
    encodeTrackedItem,
    orderTrackedItems,
    type StorageOp,
} from "../model/storage/storage";
import type { CategoryData, StoreRef, TrackedItemData } from "../types/data";
import { CommandError, localized } from "../model/commands/CommandError";
import { SCHEMA_VERSION } from "../model/storage/schema";
import {
    type Actor,
    actorFlags,
    actorFromUuid,
    actorFromUuidSync,
    baseActor,
    isTokenActor,
    worldActors,
} from "../foundry/actors";
import {
    createEmbedded,
    deleteEmbedded,
    deleteInUpdate,
    inLockedCompendium,
    modifiedTime,
    replaceInUpdate,
    updateDocument,
    updateEmbedded,
} from "../foundry/documents";
import {
    createJournal,
    findJournal,
    journalById,
    journalFlag,
    journalPages,
    ownership,
    type JournalEntry,
    type JournalEntryPage,
} from "../foundry/journals";
import { localize } from "../foundry/i18n";
import { getSetting, setSetting } from "../foundry/settings";
import { getProperty, randomId } from "../foundry/utils";
import {
    actorCollection,
    hasOwnV3Store,
    legacyActorData,
    migrateV1Data,
    ownModuleFlags,
    storeFlagKey,
    worldHasV1Data,
} from "./migration";
import { getOrInsertComputed } from "../lib/collections";
import { isRecord } from "../lib/values";

const MODULE_ID = CONSTANTS.MODULE_ID;
const PAGE_ITEM_PATH = `flags.${MODULE_ID}.${CONSTANTS.FLAGS.item}` as const;
const JOURNAL_STORE_PATH =
    `flags.${MODULE_ID}.${CONSTANTS.FLAGS.worldStore}` as const;

function applyOps(
    update: Record<string, unknown>,
    prefix: string,
    ops: StorageOp[],
) {
    for (const op of ops) {
        const key =
            op.path.length > 0 ? `${prefix}.${op.path.join(".")}` : prefix;
        // Ops carry whole values: an object replaces what's stored rather than
        // merging into it, which would keep keys it no longer has (or the
        // parts of an unreadable record stored under the same id).
        if (op.kind === "set" && isRecord(op.value))
            replaceInUpdate(update, key, op.value);
        else if (op.kind === "set") update[key] = op.value;
        else deleteInUpdate(update, key);
    }
}

/**
 * Foundry skipped a store write: a hook (a module's or the system's) vetoed
 * it, or its data didn't validate. Foundry only logs that, so it's thrown
 * here: the command fails rather than count on what wasn't saved.
 */
const writeSkipped = () =>
    new CommandError(
        "FAILED",
        localized("downtime-dnd5e.Error.StoreWriteSkipped"),
    );

const cache = new Map<string, { stamp: string; snapshot: StoreSnapshot }>();

function cached(
    key: string,
    stamp: string,
    compute: () => StoreSnapshot,
): StoreSnapshot {
    const hit = cache.get(key);
    if (hit?.stamp === stamp) return hit.snapshot;
    const snapshot = compute();
    cache.set(key, { stamp, snapshot });
    return snapshot;
}

// ── Actor store ──────────────────────────────────────────────────────────────

/** FNV-1a; only used to detect changes to a token's own flags. */
function quickHash(text: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

/**
 * Cache stamp for an actor's store. Token actors don't get a new modifiedTime
 * when their delta changes, so for them the stamp combines the base actor's
 * modifiedTime (inherited data) with a hash of the token's own module flags.
 */

function actorStamp(actor: Actor): string {
    const own = String(modifiedTime(actor));
    if (!isTokenActor(actor)) return own;
    const base = baseActor(actor);
    return `${base ? modifiedTime(base) : 0}|${quickHash(JSON.stringify(ownModuleFlags(actor) ?? null))}`;
}

function readActorStore(actor: Actor | null): StoreSnapshot | null {
    if (!actor) return null;
    const stamp = actorStamp(actor);
    return cached(`actor:${actor.uuid}`, stamp, () => {
        // V1 data of the actor's own that isn't migrated yet (e.g. an unlinked token's delta):
        // migrate in memory; the first write persists it. Checked before the merged store,
        // which a token inherits from its base actor.
        const legacy = legacyActorData(actor);
        if (legacy) {
            const report = migrateV1Data(
                legacy.items,
                legacy.categories,
                actor,
            );
            return {
                items: report.items,
                categories: report.categories,
                order: report.items.map((i) => i.id),
            };
        }
        const flags = actorFlags(actor, MODULE_ID);
        // A token without a store of its own inherits its base actor's.
        const raw =
            flags?.[storeFlagKey(actor)] ??
            (isTokenActor(actor) ? flags?.[CONSTANTS.FLAGS.store] : undefined);
        if (raw) {
            const decoded = decodeActorCollection(raw, randomId, localize);
            return {
                items: decoded.items,
                categories: decoded.categories,
                order: decoded.items.map((i) => i.id),
            };
        }
        return { items: [], categories: [], order: [] };
    });
}

/**
 * A new item whose id holds an unreadable stored record (one the snapshot
 * couldn't load): the record is kept in the item's set-aside parts, since
 * the item replaces it.
 */
function keepingUnreadable(
    item: TrackedItemData,
    storedItems: unknown,
): TrackedItemData {
    if (!isRecord(storedItems) || !Object.hasOwn(storedItems, item.id))
        return item;
    return {
        ...item,
        quarantine: [
            ...item.quarantine,
            {
                path: "",
                reason: localized("downtime-dnd5e.Data.KeptUnreadable"),
                raw: storedItems[item.id],
            },
        ],
    };
}

async function commitActorStore(
    actor: Actor,
    commit: StoreCommit,
    snapshot: StoreSnapshot,
) {
    const ACTOR_STORE_PATH = `flags.${MODULE_ID}.${storeFlagKey(actor)}`;
    if (!hasOwnV3Store(actor)) {
        // First V3 write for this actor (or token delta): persist the whole collection.
        const items = new Map(snapshot.items.map((i) => [i.id, i]));
        for (const { before, after } of commit.items) {
            if (after) items.set(after.id, after);
            else if (before) items.delete(before.id);
        }
        const ordered = orderTrackedItems(
            [...items.values()],
            commit.order ?? snapshot.order,
        );
        // A replacement, like the migration's: never merged with a store
        // written meanwhile.
        const update: Record<string, unknown> = {};
        replaceInUpdate(
            update,
            ACTOR_STORE_PATH,
            actorCollection({
                items: ordered,
                categories: commit.categories ?? snapshot.categories,
                issues: [],
            }),
        );
        if (!(await updateDocument(actor, update))) throw writeSkipped();
        return;
    }

    const update: Record<string, unknown> = {};
    const stored = ownModuleFlags(actor)?.[storeFlagKey(actor)];
    const storedItems = isRecord(stored) ? stored.items : undefined;
    for (const { before, after } of commit.items) {
        const id = (after ?? before)!.id;
        const prefix = `${ACTOR_STORE_PATH}.items.${id}`;
        if (!after) deleteInUpdate(update, prefix);
        else
            applyOps(
                update,
                prefix,
                diffTrackedItem(
                    before,
                    before ? after : keepingUnreadable(after, storedItems),
                ),
            );
    }
    if (commit.order) update[`${ACTOR_STORE_PATH}.order`] = commit.order;
    if (commit.categories)
        update[`${ACTOR_STORE_PATH}.categories`] = commit.categories;
    if (Object.keys(update).length > 0) {
        update[`${ACTOR_STORE_PATH}.schemaVersion`] = SCHEMA_VERSION;
        if (!(await updateDocument(actor, update))) throw writeSkipped();
    }
}

// ── World store (journal) ────────────────────────────────────────────────────

function isWorldJournal(
    journal: JournalEntry | undefined | null,
): journal is JournalEntry {
    return (
        !!journal &&
        journalFlag(journal, MODULE_ID, CONSTANTS.FLAGS.worldStore) !==
            undefined
    );
}

export function getWorldJournal(): JournalEntry | null {
    const id = getSetting(CONSTANTS.SETTINGS.worldJournalId);
    const byId = id ? journalById(id) : null;
    if (isWorldJournal(byId)) return byId;
    return findJournal(isWorldJournal);
}

function pageTrackedItemData(page: JournalEntryPage): unknown {
    return getProperty(page, PAGE_ITEM_PATH);
}

/** The tracked item id a page holds: its stored id, or the page's id if it has none. */
function pageItemId(page: JournalEntryPage, data: unknown): string {
    const id = (data as { id?: unknown }).id;
    return typeof id === "string" ? id : page.id;
}

/** Plain code-unit order: the same on every client, whatever its locale. */
const comparePageIds = (a: JournalEntryPage, b: JournalEntryPage) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export interface WorldPageEntry {
    key: string;
    page: JournalEntryPage;
    raw: unknown;
}

/**
 * The world journal's item pages in page order, each with the item id it
 * holds. Reads, writes and the repair tool all resolve items through this
 * (with `decodeTrackedItems`), so they agree on which page holds an item
 * when several claim the same id: the first readable one. Pages are ordered
 * by sort, then page id (the same on every client), and pages claiming one
 * id sit together at the place of the first. Re-sorting keeps the page
 * holding an item ahead of the others claiming it (`commitWorldStore`), so
 * which one holds it doesn't change.
 */
export function worldPageEntries(journal: JournalEntry): WorldPageEntry[] {
    const byKey = new Map<string, WorldPageEntry[]>();
    const pages = journalPages(journal).sort(
        (a, b) => a.sort - b.sort || comparePageIds(a, b),
    );
    for (const page of pages) {
        const raw = pageTrackedItemData(page);
        if (!raw) continue;
        const key = pageItemId(page, raw);
        getOrInsertComputed(byKey, key, () => []).push({ key, page, raw });
    }
    return [...byKey.values()].flat();
}

/** Foundry refuses a page without a name. */
function pageName(item: TrackedItemData): string {
    return item.name.trim() || localize("downtime-dnd5e.Data.Unnamed");
}

function pageFor(item: TrackedItemData, sort: number) {
    return {
        name: pageName(item),
        type: "text",
        text: { content: "" },
        sort,
        ownership: ownership(item.hidden ? "NONE" : "INHERIT"),
        flags: {
            [MODULE_ID]: { [CONSTANTS.FLAGS.item]: encodeTrackedItem(item) },
        },
    };
}

/** GM only. Creates the world journal, optionally seeded (migration). */
export async function createWorldJournal(
    items: TrackedItemData[] = [],
    categories: CategoryData[] = [],
): Promise<JournalEntry> {
    const journal = await createJournal({
        name: localize("downtime-dnd5e.Tab.Title"),
        ownership: ownership("OBSERVER"),
        flags: {
            [MODULE_ID]: {
                [CONSTANTS.FLAGS.worldStore]: {
                    schemaVersion: SCHEMA_VERSION,
                    categories,
                },
            },
        },
        pages: items.map((item, index) => pageFor(item, (index + 1) * 100)),
    });
    await setSetting(CONSTANTS.SETTINGS.worldJournalId, journal.id);
    return journal;
}

/** The last world read, and the page each of its items was read from. */
let worldRead: {
    stamp: string;
    snapshot: StoreSnapshot;
    pageByItem: Map<string, JournalEntryPage>;
} | null = null;

function readWorld(journal: JournalEntry) {
    const pages = journalPages(journal);
    const stamp = [
        journal.id,
        String(modifiedTime(journal)),
        ...pages.map((p) => `${p.id}@${modifiedTime(p)}@${p.sort}`),
    ].join("|");
    if (worldRead?.stamp === stamp) return worldRead;
    const entries = worldPageEntries(journal);
    const decoded = decodeTrackedItems(
        entries.map((e) => [e.key, e.raw]),
        randomId,
        localize,
    );
    const store = getProperty(journal, JOURNAL_STORE_PATH) as
        | { categories?: unknown }
        | undefined;
    worldRead = {
        stamp,
        snapshot: {
            items: decoded.items,
            categories: decodeCategories(store?.categories, randomId, localize),
            order: decoded.items.map((i) => i.id),
        },
        pageByItem: new Map(
            Array.from(decoded.sources, ([id, index]) => [
                id,
                entries[index]!.page,
            ]),
        ),
    };
    return worldRead;
}

function readWorldStore(): StoreSnapshot | null {
    const journal = getWorldJournal();
    return journal ? readWorld(journal).snapshot : null;
}

/** Refusal to write the world store before its V1 data is migrated. */
const worldNotMigrated = () =>
    localized("downtime-dnd5e.Error.WorldNotMigrated");

async function commitWorldStore(commit: StoreCommit) {
    let journal = getWorldJournal();
    if (!journal) {
        // The journal marks the world as migrated: creating it here would
        // leave the V1 world data unconverted for good.
        if (worldHasV1Data())
            throw new CommandError("LOCKED", worldNotMigrated());
        journal = await createWorldJournal();
    }
    const pages = journalPages(journal);
    // Only the pages items were read from are written: an unreadable page,
    // or a later one repeating an id, is left alone (the repair tool shows
    // it). Deletes and re-sorts cover every page claiming the item's id, so
    // none is left to take its place.
    const { pageByItem } = readWorld(journal);
    const claims = new Map<string, JournalEntryPage[]>();
    for (const { key, page } of worldPageEntries(journal))
        getOrInsertComputed(claims, key, () => []).push(page);
    const sortFor = (id: string, fallback: number) => {
        const index = commit.order?.indexOf(id) ?? -1;
        return index >= 0 ? (index + 1) * 100 : fallback;
    };

    const creates: object[] = [];
    const updates = new Map<string, Record<string, unknown>>();
    const deletes: string[] = [];
    const updateFor = (page: JournalEntryPage) =>
        getOrInsertComputed(updates, page.id, (id) => ({ _id: id }));
    const maxSort = pages.reduce((max, p) => Math.max(max, p.sort), 0);

    for (const { before, after } of commit.items) {
        const id = (after ?? before)!.id;
        const page = pageByItem.get(id);
        if (!after) {
            for (const claim of claims.get(id) ?? []) deletes.push(claim.id);
            continue;
        }
        if (!page) {
            creates.push(
                pageFor(
                    after,
                    sortFor(id, maxSort + (creates.length + 1) * 100),
                ),
            );
            continue;
        }
        const update = updateFor(page);
        const ops = diffTrackedItem(before, after);
        applyOps(update, PAGE_ITEM_PATH, ops);
        if (before?.name !== after.name) update.name = pageName(after);
        // `hidden` can be written unchanged (forced on when read), so the
        // page's permission follows any write of it.
        const writesHidden = ops.some(
            (op) => op.kind === "set" && op.path[0] === "hidden",
        );
        if (before?.hidden !== after.hidden || writesHidden) {
            update.ownership = ownership(after.hidden ? "NONE" : "INHERIT");
        }
    }
    if (commit.order) {
        for (const [itemId, page] of pageByItem) {
            const sort = sortFor(itemId, page.sort);
            // The page holding the item first, the others claiming it just
            // after, so the same page still holds it once re-sorted.
            const others = (claims.get(itemId) ?? []).filter(
                (claim) => claim.id !== page.id,
            );
            for (const [index, claim] of [page, ...others].entries())
                if (sort + index !== claim.sort && !deletes.includes(claim.id))
                    updateFor(claim).sort = sort + index;
        }
    }

    // Each write must be saved whole (see `writeSkipped`); a later one isn't
    // tried once one isn't.
    if (
        deletes.length &&
        !(await deleteEmbedded(journal, "JournalEntryPage", deletes))
    )
        throw writeSkipped();
    if (
        updates.size &&
        !(await updateEmbedded(journal, "JournalEntryPage", [
            ...updates.values(),
        ]))
    )
        throw writeSkipped();
    if (
        creates.length &&
        (await createEmbedded(journal, "JournalEntryPage", creates)).length <
            creates.length
    )
        throw writeSkipped();
    if (
        commit.categories &&
        !(await updateDocument(journal, {
            [`${JOURNAL_STORE_PATH}.categories`]: commit.categories,
        }))
    )
        throw writeSkipped();
}

// ── Public ───────────────────────────────────────────────────────────────────

/** A store's contents (loading a compendium actor if needed). null when the store doesn't exist. */
export async function readStore(
    store: StoreRef,
): Promise<StoreSnapshot | null> {
    return store.kind === "WORLD"
        ? readWorldStore()
        : readActorStore(await actorFromUuid(store.actorUuid));
}

/**
 * `readStore` from memory only: null for a compendium actor that isn't
 * loaded (see `actorFromUuidSync`). The world store is always in memory.
 */
export function readStoreSync(store: StoreRef): StoreSnapshot | null {
    return store.kind === "WORLD"
        ? readWorldStore()
        : readActorStore(actorFromUuidSync(store.actorUuid));
}

/** Backend used by the GM command executor. */
export const foundryStores: StoreBackend = {
    async load(store) {
        if (store.kind === "WORLD") {
            const snapshot = readWorldStore();
            if (snapshot) return snapshot;
            const empty = { items: [], categories: [], order: [] };
            // Refused up front, before any store is written (see commitWorldStore).
            return worldHasV1Data()
                ? { ...empty, readOnly: worldNotMigrated() }
                : empty;
        }
        const actor = await actorFromUuid(store.actorUuid);
        const snapshot = readActorStore(actor);
        return snapshot && actor && inLockedCompendium(actor)
            ? {
                  ...snapshot,
                  readOnly: localized("downtime-dnd5e.Error.LockedCompendium", {
                      actor: actor.name ?? "",
                  }),
              }
            : snapshot;
    },
    async commit(store, commit) {
        if (store.kind === "WORLD") await commitWorldStore(commit);
        else {
            const actor = await actorFromUuid(store.actorUuid);
            if (!actor)
                throw new CommandError(
                    "NOT_FOUND",
                    localized("downtime-dnd5e.Effect.ActorNotFound", {
                        uuid: store.actorUuid,
                    }),
                );
            const snapshot = readActorStore(actor) ?? {
                items: [],
                categories: [],
                order: [],
            };
            await commitActorStore(actor, commit, snapshot);
        }
        if (store.kind === "WORLD") worldRead = null;
        else cache.delete(`actor:${store.actorUuid}`);
    },
    async storesWith(itemId) {
        const has = (snapshot: StoreSnapshot | null) =>
            !!snapshot?.items.some((item) => item.id === itemId);
        const found: StoreRef[] = [];
        if (has(readWorldStore())) found.push({ kind: "WORLD" });
        for (const actor of worldActors())
            if (actor.uuid && has(readActorStore(actor)))
                found.push({ kind: "ACTOR", actorUuid: actor.uuid });
        return found;
    },
};
