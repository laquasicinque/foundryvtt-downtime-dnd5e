/** World and compendium Items, and what code outside the compat layer can read from one. */

import { Iter } from "it-al";
import { CONSTANTS } from "../constants";
import { SAMPLE_FLAG } from "./macros";

/** Every item in a dnd5e world is an Item5e. */
type ItemDocument = Dnd5e.latest.Item;

declare const brand: unique symbol;

/**
 * An item as code outside the compat layer sees it. At runtime it's the item
 * document itself; anything beyond these fields goes through the layer's
 * functions.
 */
export interface Item {
    readonly uuid: string;
    readonly name: string;
    readonly [brand]: "Item";
}

/** The document behind an `Item`. Compat layer only. */
export function itemDocument(item: Item): ItemDocument {
    return item as unknown as ItemDocument;
}

/** An item document as an `Item`. Compat layer only. */
export function asItem(document: Foundry.latest.Item): Item {
    return document as unknown as Item;
}

export function worldItemByName(name: string): Item | null {
    const item = game.items.getName(name);
    return item ? asItem(item) : null;
}

export async function createWorldItem(data: object): Promise<Item | null> {
    const item = await foundry.documents.Item.create(data);
    return item ? asItem(item) : null;
}

/** The parts of a world item `sampleWorldItem` and `upgradeSampleItem` read and write. */
interface SampleItemDocument {
    type: string;
    img: string | null;
    flags?: Record<string, Record<string, unknown> | undefined>;
    ownership: { default?: number };
    effects: { contents: { name: string }[] };
    update(data: Record<string, unknown>): Promise<unknown>;
}

const sampleDocument = (item: unknown) => item as SampleItemDocument;

/** How a sample world item the module made looks, for one made before samples were marked. */
export interface SampleItemLook {
    type: string;
    img: string;
    /** The name of an Active Effect it carries. */
    effectName: string;
}

/**
 * The world item the module made as its sample `key`: the one marked so
 * (`SAMPLE_FLAG`), else (made before samples were marked) the one named
 * `name` that looks as the module made it (`look`). null if there's none:
 * an item that's only named so is someone else's.
 */
export function sampleWorldItem(
    key: string,
    name: string,
    look: SampleItemLook,
): Item | null {
    const marked = game.items.find(
        (item) =>
            sampleDocument(item).flags?.[CONSTANTS.MODULE_ID]?.[SAMPLE_FLAG] ===
            key,
    );
    if (marked) return asItem(marked);
    const named = game.items.getName(name);
    if (!named) return null;
    const doc = sampleDocument(named);
    const made =
        doc.type === look.type &&
        doc.img === look.img &&
        doc.effects.contents.some((effect) => effect.name === look.effectName);
    return made ? asItem(named) : null;
}

/**
 * Bring a sample world item the module made (`sampleWorldItem`) up to how
 * samples are made now: marked as sample `key`, and players' default
 * ownership at least `defaultOwnership`.
 */
export async function upgradeSampleItem(
    item: Item,
    key: string,
    defaultOwnership: "LIMITED" | "OBSERVER",
): Promise<void> {
    const doc = sampleDocument(item);
    const update: Record<string, unknown> = {};
    if (doc.flags?.[CONSTANTS.MODULE_ID]?.[SAMPLE_FLAG] !== key)
        update[`flags.${CONSTANTS.MODULE_ID}.${SAMPLE_FLAG}`] = key;
    const level = CONST.DOCUMENT_OWNERSHIP_LEVELS[defaultOwnership];
    if ((doc.ownership.default ?? 0) < level)
        update["ownership.default"] = level;
    if (Object.keys(update).length > 0) await doc.update(update);
}

/** uuid of an item's first Active Effect. */
export function firstEffectUuid(item: Item): string | null {
    return itemDocument(item).effects.contents[0]?.uuid ?? null;
}

/** uuid of the first item in a compendium with one of these names. */
export async function compendiumItemUuid(
    packId: string,
    ...names: string[]
): Promise<string | null> {
    const pack = game.packs.get(packId);
    if (!pack) return null;
    const indexByName = Iter.from(await pack.getIndex()).groupBy((e) => e.name);
    for (const name of names) {
        const entry = indexByName.get(name)?.at(0);
        if (entry?.uuid) return entry.uuid;
    }
    return null;
}
