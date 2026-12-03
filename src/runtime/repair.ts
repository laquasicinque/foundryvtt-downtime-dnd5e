/**
 * GM repair tool backend: what the normaliser had to
 * repair or set aside in each store, and admin writes that work on the raw
 * stored data (so they can fix what the command pipeline can't load).
 * GM client only. They don't go through commands, but do wait their turn in
 * the command queue so no command writes the same store meanwhile.
 */
import { Iter } from "it-al";
import { CONSTANTS } from "../constants";
import {
    decodeActorCollection,
    decodeTrackedItems,
    encodeTrackedItem,
    type DecodedCollection,
} from "../model/storage/storage";
import type {
    QuarantinedRecord,
    StoreRef,
    TrackedItemData,
} from "../types/data";
import { type Actor, actorFromUuid, worldActors } from "../foundry/actors";
import {
    deleteAt,
    deleteDocument,
    replaceInUpdate,
    updateDocument,
} from "../foundry/documents";
import { ownership } from "../foundry/journals";
import { localize, localizeText } from "../foundry/i18n";
import { notifyInfo, notifyWarn } from "../foundry/notifications";
import { getSetting } from "../foundry/settings";
import { isActiveGM } from "../foundry/users";
import { randomId } from "../foundry/utils";
import { isRecord } from "../lib/values";
import { isStorageKey } from "../model/storage/normalize/fields";
import {
    actorCollection,
    logIssues,
    migrateV1Data,
    ownModuleFlags,
    storeFlagKey,
    v1ActorData,
} from "./migration";
import { runExclusive } from "./relay";
import {
    createWorldJournal,
    getWorldJournal,
    worldPageEntries,
} from "./stores";

const MODULE_ID = CONSTANTS.MODULE_ID;
const PAGE_ITEM_PATH = `flags.${MODULE_ID}.${CONSTANTS.FLAGS.item}`;

export interface StoreDiagnosis {
    store: StoreRef;
    label: string;
    /** Has V3 data of its own. */
    hasV3: boolean;
    /** Untouched V1 data exists to restore from. */
    hasV1Backup: boolean;
    items: number;
    /** Items that couldn't be read at all (not shown anywhere else). */
    broken: {
        key: string;
        /** Position among the store's stored items (several can claim one key in the world). */
        index: number;
        name: string | null;
        reasons: string[];
        raw: unknown;
    }[];
    /** Parts of readable items that were set aside. */
    quarantined: {
        itemId: string;
        itemName: string;
        records: QuarantinedRecord[];
    }[];
    /** Fields the normaliser fixed on read (not yet saved back). */
    repaired: { itemId: string; itemName: string; messages: string[] }[];
}

/** The world's item pages, decoded the way the store reads them (see `worldPageEntries`). */
function decodeWorld() {
    const journal = getWorldJournal();
    const entries = journal ? worldPageEntries(journal) : [];
    const decoded = decodeTrackedItems(
        entries.map((e) => [e.key, e.raw]),
        randomId,
        localize,
    );
    return { entries, decoded };
}

function rawActorStore(actor: Actor): unknown {
    return ownModuleFlags(actor)?.[storeFlagKey(actor)];
}

// Restoring replaces the V3 data, so it's only offered with V1 items to
// restore: an empty V1 list would just wipe the store.
function worldHasV1Backup(): boolean {
    const v1 = getSetting(CONSTANTS.SETTINGS.worldActivities);
    return Array.isArray(v1) && v1.length > 0;
}

function actorHasV1Backup(actor: Actor): boolean {
    const items = v1ActorData(actor)?.items;
    return Array.isArray(items) && items.length > 0;
}

function summarize(
    store: StoreRef,
    label: string,
    hasV3: boolean,
    hasV1Backup: boolean,
    decoded: Pick<DecodedCollection, "items" | "broken" | "issues">,
): StoreDiagnosis {
    const names = new Map(decoded.items.map((i) => [i.id, i.name]));
    const repaired = Iter.from(decoded.issues)
        .flatMap(({ itemId, issue }) =>
            issue.severity === "repaired" && itemId
                ? [
                      {
                          itemId,
                          message: localize("downtime-dnd5e.Data.AtPath", {
                              path: issue.path,
                              problem: localizeText(issue.message),
                          }),
                      },
                  ]
                : [],
        )
        .groupBy((entry) => entry.itemId);
    return {
        store,
        label,
        hasV3,
        hasV1Backup,
        items: decoded.items.length,
        broken: decoded.broken.map(({ key, index, result }) => ({
            key,
            index,
            name:
                typeof (result.raw as { name?: unknown } | null)?.name ===
                "string"
                    ? (result.raw as { name: string }).name
                    : null,
            reasons: result.issues.map((i) =>
                i.path
                    ? localize("downtime-dnd5e.Data.AtPath", {
                          path: i.path,
                          problem: localizeText(i.message),
                      })
                    : localizeText(i.message),
            ),
            raw: result.raw,
        })),
        quarantined: decoded.items
            .filter((i) => i.quarantine.length)
            .map((i) => ({
                itemId: i.id,
                itemName: i.name,
                records: i.quarantine,
            })),
        repaired: Array.from(repaired, ([itemId, entries]) => ({
            itemId,
            itemName: names.get(itemId) ?? itemId,
            messages: entries.map((entry) => entry.message),
        })),
    };
}

/** Diagnose the world and every actor with downtime data. */
export function diagnoseAll(): StoreDiagnosis[] {
    const results: StoreDiagnosis[] = [];
    results.push(
        summarize(
            { kind: "WORLD" },
            localize("downtime-dnd5e.Review.World"),
            !!getWorldJournal(),
            worldHasV1Backup(),
            decodeWorld().decoded,
        ),
    );
    for (const actor of worldActors()) {
        const raw = rawActorStore(actor);
        const hasV1Backup = actorHasV1Backup(actor);
        if (!raw && !hasV1Backup) continue;
        const decoded = raw
            ? decodeActorCollection(raw, randomId, localize)
            : { items: [], broken: [], issues: [] };
        results.push(
            summarize(
                { kind: "ACTOR", actorUuid: actor.uuid! },
                actor.name ?? actor.uuid!,
                !!raw,
                hasV1Backup,
                decoded,
            ),
        );
    }
    return results;
}

/**
 * Repairs rewrite whole stores in the command queue, which orders writes only
 * on the active GM's client, so only the active GM may run them.
 */
function requireActiveGM() {
    if (!isActiveGM())
        throw new Error(localize("downtime-dnd5e.Repair.ActiveGMOnly"));
}

async function requireActor(uuid: string): Promise<Actor> {
    const actor = await actorFromUuid(uuid);
    if (!actor)
        throw new Error(
            localize("downtime-dnd5e.Effect.ActorNotFound", { uuid }),
        );
    return actor;
}

/**
 * Delete one stored item that can't be read. `index` (from the diagnosis)
 * picks it among the store's stored items, and it's only deleted while it
 * still can't be read, so a readable item claiming the same key is safe.
 */
export async function deleteRawTrackedItem(
    store: StoreRef,
    key: string,
    index: number,
): Promise<void> {
    requireActiveGM();
    await runExclusive(async () => {
        if (store.kind === "WORLD") {
            const { entries, decoded } = decodeWorld();
            const broken = decoded.broken.find(
                (b) => b.index === index && b.key === key,
            );
            if (!broken)
                throw new Error(localize("downtime-dnd5e.Repair.ItemNotFound"));
            await deleteDocument(entries[broken.index]!.page);
            return;
        }
        const actor = await requireActor(store.actorUuid);
        const raw = rawActorStore(actor);
        const decoded = decodeActorCollection(raw, randomId, localize);
        if (!decoded.broken.some((b) => b.key === key))
            throw new Error(localize("downtime-dnd5e.Repair.ItemNotFound"));
        const itemsPath = `flags.${MODULE_ID}.${storeFlagKey(actor)}.items`;
        if (isStorageKey(key)) {
            await deleteAt(actor, `${itemsPath}.${key}`);
            return;
        }
        // A key an update path can't address: write the items without it.
        const items = isRecord(raw) && isRecord(raw.items) ? raw.items : {};
        const update: Record<string, unknown> = {};
        replaceInUpdate(
            update,
            itemsPath,
            Object.fromEntries(
                Object.entries(items).filter(([k]) => k !== key),
            ),
        );
        await updateDocument(actor, update);
    });
}

/**
 * Write an item back exactly as it reads now (saves the normaliser's repairs,
 * or discards quarantined parts), replacing what's stored in one update.
 */
async function rewriteTrackedItem(
    store: StoreRef,
    item: TrackedItemData,
): Promise<void> {
    const stored = encodeTrackedItem(item);
    const update: Record<string, unknown> = {};
    if (store.kind === "WORLD") {
        const { entries, decoded } = decodeWorld();
        const index = decoded.sources.get(item.id);
        const entry = index === undefined ? undefined : entries[index];
        if (!entry)
            throw new Error(
                localize("downtime-dnd5e.Repair.NotFound", { name: item.name }),
            );
        replaceInUpdate(update, PAGE_ITEM_PATH, stored);
        // Hidden (e.g. for a requirement that can't be read): so is the page.
        if (item.hidden) update.ownership = ownership("NONE");
        await updateDocument(entry.page, update);
        return;
    }
    const actor = await requireActor(store.actorUuid);
    replaceInUpdate(
        update,
        `flags.${MODULE_ID}.${storeFlagKey(actor)}.items.${item.id}`,
        stored,
    );
    await updateDocument(actor, update);
}

/** Read the parsed item from the raw store (works for items with quarantine). */
async function parsedTrackedItem(
    store: StoreRef,
    itemId: string,
): Promise<TrackedItemData | null> {
    const decoded =
        store.kind === "WORLD"
            ? decodeWorld().decoded
            : decodeActorCollection(
                  rawActorStore(await requireActor(store.actorUuid)),
                  randomId,
                  localize,
              );
    return decoded.items.find((i) => i.id === itemId) ?? null;
}

/** Save the normaliser's repairs to an item. */
export async function saveRepairs(
    store: StoreRef,
    itemId: string,
): Promise<void> {
    requireActiveGM();
    await runExclusive(async () => {
        const item = await parsedTrackedItem(store, itemId);
        if (!item)
            throw new Error(localize("downtime-dnd5e.Repair.ItemNotFound"));
        await rewriteTrackedItem(store, item);
    });
}

/** Drop the quarantined parts of an item (after copying them out if needed). */
export async function discardQuarantine(
    store: StoreRef,
    itemId: string,
): Promise<void> {
    requireActiveGM();
    await runExclusive(async () => {
        const item = await parsedTrackedItem(store, itemId);
        if (!item)
            throw new Error(localize("downtime-dnd5e.Repair.ItemNotFound"));
        await rewriteTrackedItem(store, { ...item, quarantine: [] });
    });
}

/**
 * Replace the store's V3 data with a fresh conversion of its untouched V1
 * data. Everything done in V3 for this store since the migration is lost.
 * The V1 data is converted first: if it can't be, the V3 data stays.
 */
export async function restoreFromV1(store: StoreRef): Promise<void> {
    // Like the migration, this writes as the active GM, in its command queue.
    requireActiveGM();
    await runExclusive(async () => {
        const { where, report } =
            store.kind === "WORLD"
                ? await restoreWorld()
                : await restoreActor(store.actorUuid);
        const issues = logIssues(where, report.issues);
        const message = localize("downtime-dnd5e.V3.MigrationDone", {
            items: report.items.length,
            stores: 1,
            issues,
        });
        if (issues > 0) notifyWarn(message);
        else notifyInfo(message);
    });
}

async function restoreWorld() {
    if (!worldHasV1Backup())
        throw new Error(localize("downtime-dnd5e.Repair.NoWorldV1"));
    const report = migrateV1Data(
        getSetting(CONSTANTS.SETTINGS.worldActivities),
        getSetting(CONSTANTS.SETTINGS.worldCategories),
        null,
    );
    if (report.items.length === 0)
        throw new Error(localize("downtime-dnd5e.Repair.V1Unreadable"));
    const old = getWorldJournal();
    // The new journal becomes the world's before the old one goes.
    await createWorldJournal(report.items, report.categories);
    await deleteDocument(old);
    return { where: localize("downtime-dnd5e.V3.WorldDowntimes"), report };
}

async function restoreActor(uuid: string) {
    const actor = await requireActor(uuid);
    const v1 = v1ActorData(actor);
    if (!v1 || !actorHasV1Backup(actor))
        throw new Error(
            localize("downtime-dnd5e.Repair.NoActorV1", {
                actor: actor.name ?? "",
            }),
        );
    const report = migrateV1Data(v1.items, v1.categories, actor);
    if (report.items.length === 0)
        throw new Error(localize("downtime-dnd5e.Repair.V1Unreadable"));
    // One update replacing the store, so there's never a moment without one.
    const update: Record<string, unknown> = {};
    replaceInUpdate(
        update,
        `flags.${MODULE_ID}.${storeFlagKey(actor)}`,
        actorCollection(report),
    );
    await updateDocument(actor, update);
    return { where: actor.name ?? actor.uuid!, report };
}
