/** World and compendium Items, and what code outside the compat layer can read from one. */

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
