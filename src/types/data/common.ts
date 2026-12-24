/** Shared basics: ids, store references and item locations. */
export type Id = string;

/** A character's (or NPC's, or unlinked token's) own tracked items. */
export interface ActorStoreRef {
    kind: "ACTOR";
    actorUuid: string;
}

/** The world's shared tracked items. */
export interface WorldStoreRef {
    kind: "WORLD";
}

/** Where a tracked item lives. Not part of the item's data. */
export type StoreRef = ActorStoreRef | WorldStoreRef;

/**
 * dnd5e ability and skill keys ("str", "ath", …), as stored: plain strings,
 * since modules can add keys to CONFIG.DND5E. The normaliser doesn't check
 * them; src/dnd5e narrows them (`isAbilityKey`/`isSkillKey`) before a roll.
 */
export type AbilityKey = string;
export type SkillKey = string;

export type CompareOp = "lt" | "lte" | "eq" | "gte" | "gt";

export interface ItemLocation {
    store: StoreRef;
    itemId: Id;
}

export type SchemaVersion = 3;

/** Generates ids (foundry.utils.randomID at runtime, counters in tests). */
export type IdGenerator = () => Id;
