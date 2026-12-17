/**
 * Document reads and writes. Update data is passed as plain objects with
 * dotted keys, so it's typed loosely here.
 */

import { Iter } from "it-al";
import { CONSTANTS } from "../constants";
import { isRecord } from "../lib/values";

interface Updatable {
    update(data: Record<string, unknown>): Promise<unknown>;
    updateSource(
        changes: Record<string, unknown>,
        options: { dryRun: true; fallback: false },
    ): object;
}

interface Deletable {
    delete(): Promise<unknown>;
}

interface HasStats {
    _stats?: { modifiedTime?: number | null };
}

interface WithEmbedded {
    createEmbeddedDocuments(
        type: string,
        data: object[],
        operation?: { keepId?: boolean },
    ): Promise<{ uuid?: string | null }[]>;
    getEmbeddedDocument(
        type: string,
        id: string,
    ):
        | {
              uuid?: string | null;
              flags?: Record<string, Record<string, unknown> | undefined>;
          }
        | undefined;
    updateEmbeddedDocuments(
        type: string,
        updates: object[],
    ): Promise<{ id?: string | null }[]>;
    deleteEmbeddedDocuments(
        type: string,
        ids: string[],
    ): Promise<{ id?: string | null }[]>;
}

/**
 * Whether Foundry skipped `data`, an update of `document` that came back
 * without it: Foundry leaves out (and only logs) an update a hook or the
 * document itself vetoed, or whose data doesn't validate, as well as one
 * that changes nothing. A dry run of the same update, as Foundry's own,
 * tells them apart: it changes something (or throws) only if skipped.
 */
function skipped(document: unknown, data: Record<string, unknown>): boolean {
    if (!document) return true;
    try {
        const diff = (document as Updatable).updateSource(data, {
            dryRun: true,
            fallback: false,
        });
        return Object.keys(diff).length > 0;
    } catch {
        return true;
    }
}

/**
 * Update a document. Resolves to false if Foundry skipped the update (see
 * `skipped`), true once it's saved or if it changes nothing.
 */
export async function updateDocument(
    document: unknown,
    data: Record<string, unknown>,
): Promise<boolean> {
    const updated = await (document as Updatable).update(data);
    return updated !== undefined || !skipped(document, data);
}

/**
 * Delete a document. Resolves to false if Foundry skipped it (a hook
 * vetoed it: Foundry only logs that), true once deleted or if there's none.
 */
export async function deleteDocument(document: unknown): Promise<boolean> {
    if (!document) return true;
    return (await (document as Deletable).delete()) !== undefined;
}

/**
 * Delete `path` in an update. v14 marks it with a ForcedDeletion value;
 * earlier versions use a `-=key` key instead.
 */
export function deleteInUpdate(
    update: Record<string, unknown>,
    path: string,
): void {
    update[path] = new foundry.data.operators.ForcedDeletion();
}

/**
 * Replace `path` in an update outright: an update otherwise merges objects,
 * keeping keys the new value no longer has.
 */
export function replaceInUpdate(
    update: Record<string, unknown>,
    path: string,
    value: unknown,
): void {
    update[path] = foundry.data.operators.ForcedReplacement.create(value);
}

/** Delete one (dotted) key of a document. Resolves as `updateDocument`. */
export async function deleteAt(
    document: unknown,
    path: string,
): Promise<boolean> {
    const update: Record<string, unknown> = {};
    deleteInUpdate(update, path);
    return updateDocument(document, update);
}

/**
 * What a document made by this module was made for, as plain strings (for
 * a milestone action: its store, item, event and action). Kept in the
 * document's flags and compared as a whole.
 */
export type DocumentOrigin = Readonly<Record<string, string>>;

/** Flag marking a document made by `createEmbeddedOnce`, with its id. */
const ONCE_FLAG = "createdOnce";
/** Flag holding a document's `DocumentOrigin`. Absent on older documents. */
const ORIGIN_FLAG = "createdFor";

/** `data` with `marks` added to the module's flags. */
function withMarks(data: object, marks: Record<string, unknown>): object {
    const flags = (data as { flags?: Record<string, object> }).flags ?? {};
    return {
        ...data,
        flags: {
            ...flags,
            [CONSTANTS.MODULE_ID]: { ...flags[CONSTANTS.MODULE_ID], ...marks },
        },
    };
}

function sameOrigin(stored: unknown, origin: DocumentOrigin): boolean {
    if (!isRecord(stored)) return false;
    const entries = Object.entries(origin);
    return (
        Object.keys(stored).length === entries.length &&
        entries.every(([key, value]) => stored[key] === value)
    );
}

/**
 * Create embedded documents (marked with `origin`); resolves to their uuids.
 * Fewer than `data` if Foundry skipped some (a hook vetoed them, or their
 * data doesn't validate: Foundry only logs that).
 */
export async function createEmbedded(
    parent: unknown,
    type: string,
    data: object[],
    origin?: DocumentOrigin,
): Promise<string[]> {
    const created = await (parent as WithEmbedded).createEmbeddedDocuments(
        type,
        origin
            ? data.map((d) => withMarks(d, { [ORIGIN_FLAG]: origin }))
            : data,
    );
    return created.flatMap((doc) => (doc.uuid ? [doc.uuid] : []));
}

/**
 * Create one embedded document with the id `id`, unless this already did
 * (e.g. the same command was applied twice): the document is marked with
 * `id` (and `origin`) in the module's flags, and only a document marked
 * with both is reused (or with `id` alone, made before origins were
 * marked). Resolves to its uuid, or null if `id` belongs to another
 * document.
 */
export async function createEmbeddedOnce(
    parent: unknown,
    type: string,
    data: object,
    id: string,
    origin?: DocumentOrigin,
): Promise<string[] | null> {
    const embedded = parent as WithEmbedded;
    /** The document with `id`: ours (its uuid), someone else's (null), or none. */
    const existing = () => {
        const doc = embedded.getEmbeddedDocument(type, id);
        if (!doc) return undefined;
        const flags = doc.flags?.[CONSTANTS.MODULE_ID];
        const ours =
            flags?.[ONCE_FLAG] === id &&
            (origin === undefined ||
                flags[ORIGIN_FLAG] === undefined ||
                sameOrigin(flags[ORIGIN_FLAG], origin));
        return ours && doc.uuid ? [doc.uuid] : null;
    };
    const found = existing();
    if (found !== undefined) return found;
    const marked = withMarks(
        { ...data, _id: id },
        { [ONCE_FLAG]: id, ...(origin && { [ORIGIN_FLAG]: origin }) },
    );
    try {
        const created = await embedded.createEmbeddedDocuments(type, [marked], {
            keepId: true,
        });
        return created.flatMap((doc) => (doc.uuid ? [doc.uuid] : []));
    } catch (error) {
        // Created meanwhile by another client applying the same command.
        const raced = existing();
        if (raced) return raced;
        throw error;
    }
}

/**
 * Update embedded documents (each update with its `_id`). Resolves to false
 * if Foundry skipped any (see `skipped`), true once all are saved or
 * change nothing.
 */
export async function updateEmbedded(
    parent: unknown,
    type: string,
    updates: Iterable<Record<string, unknown>>,
): Promise<boolean> {
    const embedded = parent as WithEmbedded;
    const list = Array.isArray(updates) ? updates : [...updates];
    const updated = await embedded.updateEmbeddedDocuments(type, list);
    const saved = new Set(updated.map((doc) => doc.id));
    // (Foundry refuses an update without an `_id` outright.)
    return list.every((update) => {
        const id = String(update._id);
        return (
            saved.has(id) ||
            !skipped(embedded.getEmbeddedDocument(type, id), update)
        );
    });
}

/**
 * Delete embedded documents. Resolves to false if Foundry skipped any (a
 * hook vetoed it: Foundry only logs that).
 */
export async function deleteEmbedded(
    parent: unknown,
    type: string,
    ids: Iterable<string>,
): Promise<boolean> {
    const list = Array.isArray(ids) ? ids : [...ids];
    const deleted = await (parent as WithEmbedded).deleteEmbeddedDocuments(
        type,
        list,
    );
    const gone = new Set(deleted.map((doc) => doc.id));
    return list.every((id) => gone.has(id));
}

/** When the document was last modified (0 if unknown). */
export function modifiedTime(document: unknown): number {
    return (document as HasStats)?._stats?.modifiedTime ?? 0;
}

/** The plain parts of a document every lookup can show. */
export interface DocumentSummary {
    uuid: string;
    name: string | null;
    /** "Actor", "Item", … ("" if unknown). */
    documentName: string;
}

const summarize = (uuid: string, doc: unknown): DocumentSummary | null => {
    if (!doc) return null;
    const { name, documentName } = doc as {
        name?: string | null;
        documentName?: string;
    };
    return { uuid, name: name ?? null, documentName: documentName ?? "" };
};

/** A document by uuid, loading it from its compendium if needed. */
export async function documentSummary(
    uuid: string,
): Promise<DocumentSummary | null> {
    try {
        return summarize(uuid, await fromUuid(uuid));
    } catch {
        return null;
    }
}

/**
 * `documentSummary` from memory only. Finds world documents and what's
 * embedded in them; for compendium content, the index entry (no
 * `documentName`) or null until the document is loaded.
 */
export function documentSummarySync(uuid: string): DocumentSummary | null {
    try {
        return summarize(uuid, fromUuidSync(uuid));
    } catch {
        return null;
    }
}

/** Whether the document is in a locked compendium (so it can't be updated). */
export function inLockedCompendium(document: unknown): boolean {
    const { pack } = document as { pack?: string | null };
    return !!pack && !!game.packs.get(pack)?.locked;
}

/** A document by uuid (loading it from a compendium if needed). */
export async function documentByUuid(uuid: string): Promise<unknown> {
    const doc = await fromUuid(uuid);
    return doc ?? null;
}

/** A document's data as a plain object (for copying), with its type. */
export async function documentData(
    uuid: string,
): Promise<{ documentName: string; data: Record<string, unknown> } | null> {
    const doc = (await fromUuid(uuid)) as {
        documentName: string;
        toObject(): Record<string, unknown>;
    } | null;
    return doc
        ? { documentName: doc.documentName, data: doc.toObject() }
        : null;
}

/** An Item's fields used to match it on an actor. */
export interface ItemMatchFields {
    name: string | null;
    identifier: string | null;
    /** Its compendium source: the item itself if it's in a pack. */
    sourceUuid: string | null;
}

export async function itemMatchFields(
    uuid: string,
): Promise<ItemMatchFields | null> {
    const doc = (await fromUuid(uuid)) as {
        name?: string;
        system?: { identifier?: string };
        _stats?: { compendiumSource?: string | null };
        pack?: string | null;
    } | null;
    if (!doc) return null;
    return {
        name: doc.name ?? null,
        identifier: doc.system?.identifier || null,
        sourceUuid: doc.pack ? uuid : (doc._stats?.compendiumSource ?? null),
    };
}

/**
 * Delete documents by uuid, skipping any that no longer exist. Embedded
 * documents are deleted with one request per parent and type; the rest one
 * at a time, all in parallel. Documents inside another listed document go
 * with it. Resolves to the uuids of those Foundry skipped (a hook vetoed
 * it: Foundry only logs that).
 */
export async function deleteByUuids(uuids: string[]): Promise<string[]> {
    const documents = Iter.from(
        await Promise.all(uuids.map((uuid) => fromUuid(uuid))),
    )
        .filterNullish()
        .toArray();
    return deleteAll(documents);
}

/** The parts of a document `madeFor` reads. */
interface Made {
    id?: string | null;
    uuid?: string | null;
    parent?: Made | null;
    flags?: Record<string, Record<string, unknown> | undefined>;
}

/**
 * Whether this module made the document for `origin`, so deleting it undoes
 * only that: an embedded document marked with `origin`, or, made before
 * origins were marked, one `createEmbeddedOnce` made inside `ownerUuid`
 * (whose owners could delete it themselves), or anywhere with
 * `olderAnywhere` (listed by the world store's history, a GM's own).
 * Never a standalone document.
 */
export function madeFor(
    document: unknown,
    origin: DocumentOrigin,
    ownerUuid: string | null,
    olderAnywhere = false,
): boolean {
    const doc = document as Made;
    if (!doc.parent) return false;
    const flags = doc.flags?.[CONSTANTS.MODULE_ID];
    if (flags?.[ORIGIN_FLAG] !== undefined)
        return sameOrigin(flags[ORIGIN_FLAG], origin);
    if (!doc.id || flags?.[ONCE_FLAG] !== doc.id) return false;
    if (olderAnywhere) return true;
    if (!ownerUuid) return false;
    for (let p: Made | null | undefined = doc.parent; p; p = p.parent)
        if (p.uuid === ownerUuid) return true;
    return false;
}

/** The documents by uuid, null for those that don't exist (or aren't uuids). */
async function documentsByUuid(
    uuids: string[],
): Promise<{ uuid: string; document: Foundry.latest.Document | null }[]> {
    return Promise.all(
        uuids.map(async (uuid) => {
            try {
                return { uuid, document: await fromUuid(uuid) };
            } catch {
                // Not a uuid (history can be edited): nothing there.
                return { uuid, document: null };
            }
        }),
    );
}

/** Those of `uuids` whose documents exist and are `madeFor` `origin` (inside `ownerUuid`). */
export async function documentsMadeFor(
    uuids: string[],
    origin: DocumentOrigin,
    ownerUuid: string | null,
): Promise<string[]> {
    return (await documentsByUuid(uuids)).flatMap(({ uuid, document }) =>
        document && madeFor(document, origin, ownerUuid) ? [uuid] : [],
    );
}

/**
 * Whether the document exists and the user can't observe it: compendium
 * content goes by its pack's ownership for the user's role, embedded
 * documents by their parent's. False if it doesn't exist.
 */
export async function hiddenFromUser(
    uuid: string,
    userId: string,
): Promise<boolean> {
    const [{ document }] = await documentsByUuid([uuid]);
    if (!document) return false;
    const user = game.users.get(userId);
    return !user || !document.testUserPermission(user, "OBSERVER");
}

/**
 * `deleteByUuids` for only the documents `madeFor` `origin`. Resolves to the
 * uuids it kept: those not made for it (`kept`), and those Foundry skipped
 * (`refused`). Documents that no longer exist aren't listed.
 */
export async function deleteMadeFor(
    uuids: string[],
    origin: DocumentOrigin,
    ownerUuid: string | null,
    olderAnywhere = false,
): Promise<{ kept: string[]; refused: string[] }> {
    const ours: Foundry.latest.Document[] = [];
    const kept: string[] = [];
    for (const { uuid, document } of await documentsByUuid(uuids)) {
        if (!document) continue;
        if (madeFor(document, origin, ownerUuid, olderAnywhere))
            ours.push(document);
        else kept.push(uuid);
    }
    return { kept, refused: await deleteAll(ours) };
}

/**
 * What the documents were made for moved: those `madeFor` `from` (inside
 * `ownerUuid`) are marked as made for `to`. Older documents, marked only
 * by `createEmbeddedOnce`, only inside `ownerUuid`: nothing else shows
 * which action made them. Resolves to the uuids of those whose update
 * Foundry skipped (see `updateDocument`).
 */
export async function remarkMadeFor(
    uuids: string[],
    from: DocumentOrigin,
    to: DocumentOrigin,
    ownerUuid: string | null,
): Promise<string[]> {
    const path = `flags.${CONSTANTS.MODULE_ID}.${ORIGIN_FLAG}`;
    const refused = await Promise.all(
        (await documentsByUuid(uuids)).map(async ({ uuid, document }) => {
            if (!document || !madeFor(document, from, ownerUuid)) return [];
            const update: Record<string, unknown> = {};
            replaceInUpdate(update, path, to);
            return (await updateDocument(document, update)) ? [] : [uuid];
        }),
    );
    return refused.flat();
}

/**
 * Delete the documents (see `deleteByUuids`). Resolves to the uuids of
 * those Foundry skipped: it leaves a vetoed document out of what it
 * deleted, and only logs that. What's inside a listed document goes (or
 * stays) with it.
 */
async function deleteAll(
    documents: Foundry.latest.Document[],
): Promise<string[]> {
    const listed = Iter.from(documents).pluck("uuid").toSet();
    const insideListed = (document: Foundry.latest.Document) => {
        for (let p = document.parent; p; p = p.parent)
            if (listed.has(p.uuid)) return true;
        return false;
    };
    const [embedded, standalone] = Iter.from(documents)
        .filter((document) => !insideListed(document))
        .partition((document) => !!document.parent);
    const groups = Iter.from(embedded).groupBy(
        (document) => `${document.parent?.uuid}:${document.documentName}`,
    );
    const deleted = new Set<string>();
    await Promise.all([
        // Every document in a group has the same parent and type.
        ...Iter.from(groups.values()).map(async (group) => {
            const gone = await group[0].parent?.deleteEmbeddedDocuments(
                group[0].documentName,
                group.map((document) => document.id),
            );
            const ids = new Set((gone ?? []).map((document) => document?.id));
            for (const document of group)
                if (ids.has(document.id)) deleted.add(document.uuid);
        }),
        ...standalone.map(async (document) => {
            if ((await document.delete()) !== undefined)
                deleted.add(document.uuid);
        }),
    ]);
    const gone = (document: Foundry.latest.Document) => {
        for (let d: typeof document.parent = document; d; d = d.parent)
            if (deleted.has(d.uuid)) return true;
        return false;
    };
    return documents
        .filter((document) => !gone(document))
        .map((document) => document.uuid);
}

/** A document from a create/update/delete hook is this journal entry or one of its pages. */
export function touchesJournal(document: unknown, journalId: string): boolean {
    const d = document as { id?: string; parent?: { id?: string } };
    return d.id === journalId || d.parent?.id === journalId;
}

/**
 * A document from a create/update/delete hook is this actor, its token or
 * delta, the base actor of a token actor, or embedded in the actor (items,
 * effects).
 */
export function touchesActor(document: unknown, actorUuid: string): boolean {
    const d = document as {
        uuid?: string;
        id?: string;
        actor?: { uuid?: string };
        parent?: { uuid?: string; actor?: { uuid?: string } };
    };
    if (d.uuid === actorUuid) return true;
    if (d.actor?.uuid === actorUuid || d.parent?.actor?.uuid === actorUuid)
        return true;
    if (d.parent?.uuid === actorUuid) return true;
    return !!d.id && actorUuid.endsWith(`Actor.${d.id}`);
}

/** Token fields that change its actor's data (not position, size, vision …). */
const TOKEN_ACTOR_FIELDS = ["delta", "actorData", "actorLink", "actorId"];

/** An `updateToken` hook's `changes` can change the token's actor data. */
export function tokenUpdateTouchesActor(changes: unknown): boolean {
    return (
        !isRecord(changes) ||
        TOKEN_ACTOR_FIELDS.some((field) => field in changes)
    );
}

/**
 * An actor, actor delta or token update hook's `changes` can change the
 * actor's name or its flags in `scope` (directly, through a token's delta, or
 * by the token switching actor). Unknown shapes count as a change.
 */
export function updateTouchesFlags(changes: unknown, scope: string): boolean {
    if (!isRecord(changes)) return true;
    if (["name", "actorData", "actorLink", "actorId"].some((f) => f in changes))
        return true;
    if ("delta" in changes && updateTouchesFlags(changes.delta, scope))
        return true;
    if (!("flags" in changes)) return false;
    const flags = changes.flags;
    // Also "-=scope" deletions.
    return (
        !isRecord(flags) ||
        Object.keys(flags).some((key) => key.includes(scope))
    );
}
