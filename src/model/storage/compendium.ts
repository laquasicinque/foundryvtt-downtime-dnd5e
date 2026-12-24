/**
 * Tracked items saved in a compendium: one journal entry each, readable as a
 * plain journal without this module (the name as its title, the description
 * on its first page, a page per method). The module reads only the data in
 * the flags; the text is a copy for people.
 *
 * An item saved here is its setup only: no history, no progress. It keeps an
 * id of its own, whatever id the entry gets when it's copied elsewhere, so
 * references between items saved together still find each other.
 */
import { CONSTANTS } from "../../constants";
import { isRecord } from "../../lib/values";
import type {
    CategoryData,
    Id,
    MilestoneAction,
    TrackedItemData,
} from "../../types/data";
import { referencedIds, remapRefs } from "../rules/refs";
import { parseTrackedItem, type ParseOptions } from "./normalize/item";
import { SCHEMA_VERSION } from "./schema";

const { MODULE_ID, FLAGS } = CONSTANTS;

export type SavedCategory = Omit<CategoryData, "id">;

/** What an entry's flag holds: the item without its methods, which are on their pages. */
interface StoredEntry {
    schemaVersion: number;
    id: Id;
    item: Record<string, unknown>;
    /** In order; every one has a page. */
    methodIds: Id[];
    category: SavedCategory | null;
}

/** A page of the journal entry made for an item. */
export interface EntryPage {
    name: string;
    type: string;
    text: { content: string; format: number };
    sort: number;
    flags: Record<string, Record<string, unknown>>;
}

/** The journal entry made for an item. */
export interface EntryData {
    _id: string;
    name: string;
    flags: Record<string, Record<string, unknown>>;
    pages: EntryPage[];
}

/** The parts of a journal entry read back (at runtime, from the document). */
export interface EntrySource {
    id: string;
    flags: unknown;
    pages: { flags: unknown }[];
}

/** A tracked item read from a compendium entry. */
export interface SavedDowntime {
    item: TrackedItemData;
    category: SavedCategory | null;
}

export interface EntryOptions {
    category: SavedCategory | null;
    /** Title of the page with the description. */
    descriptionTitle: string;
    /** `flags.core.sheetClass`: without the module, Foundry falls back to its journal sheet. */
    sheetClass: string;
    escapeHTML: (text: string) => string;
}

const moduleFlags = (flags: unknown): Record<string, unknown> => {
    const own = isRecord(flags) ? flags[MODULE_ID] : null;
    return isRecord(own) ? own : {};
};

/**
 * The items among `others` that `item` refers to, directly or through each
 * other (`item` itself not included).
 */
export function linkedItems(
    item: TrackedItemData,
    others: readonly TrackedItemData[],
): TrackedItemData[] {
    const byId = new Map(others.map((other) => [other.id, other]));
    const found = new Map<Id, TrackedItemData>();
    const visit = (from: TrackedItemData) => {
        for (const id of referencedIds(from)) {
            const target = byId.get(id);
            if (!target || id === item.id || found.has(id)) continue;
            found.set(id, target);
            visit(target);
        }
    };
    visit(item);
    return [...found.values()];
}

/** Items with new ids (from `newId`), and the references among them following. */
export function withNewIds(
    items: readonly TrackedItemData[],
    newId: () => Id,
): TrackedItemData[] {
    const own = items.map(() => newId());
    const ids = new Map<Id, Id>();
    // Copies of one item can share an id: references go to the first.
    for (const [index, { id }] of items.entries())
        if (!ids.has(id)) ids.set(id, own[index]!);
    return items.map((item, index) => ({
        ...remapRefs(item, ids),
        id: own[index]!,
    }));
}

function actionUuids(action: MilestoneAction): (string | null)[] {
    const recipients =
        "recipient" in action && action.recipient?.type === "ACTOR"
            ? action.recipient.actorUuids
            : [];
    switch (action.kind) {
        case "GRANT_ITEM":
        case "APPLY_EFFECT":
            return [action.sourceUuid, ...recipients];
        case "MACRO":
            return [action.macroUuid, action.undoMacroUuid];
        default:
            return recipients;
    }
}

/** Uuids (or, for older macros, names) of the documents an item uses. */
function documentsUsed(item: TrackedItemData): (string | null)[] {
    const requirements = [
        ...item.requirements,
        ...item.methods.flatMap((method) => method.requirements),
    ];
    return [
        ...item.methods.map((method) =>
            method.kind === "MACRO"
                ? method.macroUuid || method.macroName
                : null,
        ),
        ...requirements.map(({ test }) =>
            test.kind === "MACRO" ? test.macroUuid : null,
        ),
        ...item.milestones.flatMap((milestone) =>
            milestone.actions.flatMap(actionUuids),
        ),
    ];
}

/**
 * Whether any of `items` uses something only this world has: a document
 * outside a compendium, or a tracked item that isn't one of them.
 */
export function needsThisWorld(items: readonly TrackedItemData[]): boolean {
    const ids = new Set(items.map((item) => item.id));
    return items.some(
        (item) =>
            [...referencedIds(item)].some((id) => !ids.has(id)) ||
            documentsUsed(item).some(
                (uuid) => !!uuid && !uuid.startsWith("Compendium."),
            ),
    );
}

/** The journal entry for `item` (with its id, if that's free). */
export function buildEntry(
    item: TrackedItemData,
    options: EntryOptions,
): EntryData {
    const {
        id,
        history: _history,
        quarantine: _quarantine,
        createdBy: _createdBy,
        source: _source,
        schemaVersion: _schemaVersion,
        methods,
        ...config
    } = structuredClone(item);
    const stored: StoredEntry = {
        schemaVersion: SCHEMA_VERSION,
        id,
        item: { ...config, categoryId: null },
        methodIds: methods.map((method) => method.id),
        category: options.category,
    };
    const page = (
        name: string,
        content: string,
        position: number,
        flags: EntryPage["flags"] = {},
    ): EntryPage => ({
        name,
        type: "text",
        // 1: HTML
        text: { content, format: 1 },
        sort: position * 100,
        flags,
    });
    return {
        _id: id,
        name: item.name,
        flags: {
            core: { sheetClass: options.sheetClass },
            [MODULE_ID]: { [FLAGS.compendiumItem]: stored },
        },
        pages: [
            page(options.descriptionTitle, item.description, 1),
            ...methods.map((method, index) =>
                page(
                    // Foundry refuses a page without a name.
                    method.name.trim() || String(index + 1),
                    method.description
                        ? `<p>${options.escapeHTML(method.description)}</p>`
                        : "",
                    index + 2,
                    { [MODULE_ID]: { [FLAGS.compendiumMethod]: method } },
                ),
            ),
        ],
    };
}

function readCategory(raw: unknown): SavedCategory | null {
    if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name)
        return null;
    const { name, description } = raw;
    return {
        name,
        description: typeof description === "string" ? description : "",
    };
}

/** Whether a journal entry with these flags is a saved downtime. */
export const isSavedDowntime = (flags: unknown): boolean =>
    isRecord(moduleFlags(flags)[FLAGS.compendiumItem]);

/** What a list shows of a saved downtime, from its entry's flags; null for other entries. */
export function savedSummary(
    flags: unknown,
): { img: string; category: string } | null {
    const stored = moduleFlags(flags)[FLAGS.compendiumItem];
    if (!isRecord(stored)) return null;
    const { item, category } = stored;
    // Compendium indexes give other entries the same fields, without values.
    if (!isRecord(item) || typeof item.img !== "string") return null;
    return {
        img: item.img,
        category: readCategory(category)?.name ?? "",
    };
}

/** The id of the downtime saved in an entry; null for other entries. */
export function savedId(entry: { id: string; flags: unknown }): Id | null {
    const stored = moduleFlags(entry.flags)[FLAGS.compendiumItem];
    if (!isRecord(stored)) return null;
    return typeof stored.id === "string" && stored.id ? stored.id : entry.id;
}

const methodIdOf = (page: { flags: unknown }): unknown => {
    const method = moduleFlags(page.flags)[FLAGS.compendiumMethod];
    return isRecord(method) ? method.id : null;
};

/**
 * How an entry's pages change to those of `next`: each method keeps its page,
 * and the first page that isn't a method's is the description. Any other page
 * is someone's own, and stays.
 */
export function planPages(
    current: readonly { id: string; flags: unknown }[],
    next: readonly EntryPage[],
): {
    create: EntryPage[];
    update: { id: string; page: EntryPage }[];
    remove: string[];
} {
    const byMethod = new Map(
        current.map((page) => [methodIdOf(page), page.id]).toReversed() as [
            unknown,
            string,
        ][],
    );
    const create: EntryPage[] = [];
    const update: { id: string; page: EntryPage }[] = [];
    for (const page of next) {
        const id = byMethod.get(methodIdOf(page));
        if (id === undefined) create.push(page);
        else update.push({ id, page });
    }
    const kept = new Set(next.map(methodIdOf));
    return {
        create,
        update,
        remove: current
            .filter((page) => !kept.has(methodIdOf(page)))
            .map((page) => page.id),
    };
}

/**
 * The item saved in a journal entry, or null if it can't be read whole: the
 * entry isn't a saved downtime, a method's page is gone, or a part is broken.
 */
export function readEntry(
    entry: EntrySource,
    options: ParseOptions,
): SavedDowntime | null {
    const stored = moduleFlags(entry.flags)[FLAGS.compendiumItem];
    if (
        !isRecord(stored) ||
        !isRecord(stored.item) ||
        !Array.isArray(stored.methodIds)
    )
        return null;
    const onPages = new Map<unknown, unknown>();
    for (const page of entry.pages) {
        const method = moduleFlags(page.flags)[FLAGS.compendiumMethod];
        // The first of a method's pages, as `planPages` takes it.
        if (isRecord(method) && !onPages.has(method.id))
            onPages.set(method.id, method);
    }
    const methods = stored.methodIds.map((id) => onPages.get(id));
    if (methods.includes(undefined)) return null;
    const { value } = parseTrackedItem(
        // A copy: the document's own data must not change through the item.
        structuredClone({
            ...stored.item,
            methods,
            id: savedId(entry),
            schemaVersion: stored.schemaVersion,
            categoryId: null,
            history: [],
            quarantine: [],
        }),
        options,
    );
    if (!value || value.quarantine.length > 0) return null;
    return { item: value, category: readCategory(stored.category) };
}
