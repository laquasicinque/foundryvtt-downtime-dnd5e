import type { AbilityKey, SkillKey } from "./data";

/** Keys are dnd5e's, plus any a module adds to CONFIG.DND5E; a key the actor lacks is undefined. */
export interface ActorView {
    /** Proficiency multiplier: 0 none, 0.5 half, 1 proficient, 2 expertise. */
    skills: Partial<Record<SkillKey, { proficiency: number; total: number }>>;
    abilities: Partial<Record<AbilityKey, { score: number; mod: number }>>;
    /** Tool keys the actor is proficient in (proficiency >= 1). */
    toolProficiencies: ReadonlySet<string>;
    items: readonly ActorItemView[];
}

export interface ActorItemView {
    name: string;
    identifier: string | null;
    sourceUuid: string | null;
    quantity: number;
}
