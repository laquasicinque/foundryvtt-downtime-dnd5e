/** Macros: lookups and execution, and what code outside the compat layer can read from one. */
import { CONSTANTS } from "../constants";

type MacroDocument = Foundry.latest.Macro;

/**
 * Flag (in the module's scope) a GM sets on a macro so a player's change to
 * an actor's items runs it without waiting for a GM's approval.
 */
export const ALLOW_FROM_ACTOR_ITEMS = "allowFromActorItems";

declare const brand: unique symbol;

/** A macro as code outside the compat layer sees it (at runtime, the document itself). */
export interface Macro {
    readonly uuid: string;
    readonly name: string;
    readonly [brand]: "Macro";
}

const macroDocument = (macro: Macro) => macro as unknown as MacroDocument;
const asMacro = (document: MacroDocument) => document as unknown as Macro;

export function macroByName(name: string): Macro | null {
    const macro = game.macros.getName(name);
    return macro ? asMacro(macro) : null;
}

/** A macro by uuid, falling back to a world macro by name. */
export async function findMacro(
    uuid: string | null,
    name: string | null = null,
): Promise<Macro | null> {
    const doc = uuid ? await fromUuid<MacroDocument>(uuid) : null;
    const byUuid = doc?.documentName === "Macro" ? asMacro(doc) : null;
    return byUuid ?? (name ? macroByName(name) : null);
}

/**
 * Whether a GM may run the macro for downtime config a player can write
 * (an actor's store is flags its owners can change): no player owns it, by
 * default or by name, so no player wrote its code, and a GM made it. (A
 * world macro's author always owns it. Compendium content is owned by
 * role, through its pack, not by its author.)
 */
export function isTrustedMacro(macro: Macro): boolean {
    const doc = macroDocument(macro);
    const playerOwns = game.users.contents.some(
        (user) => !user.isGM && doc.testUserPermission(user, "OWNER"),
    );
    if (playerOwns) return false;
    if (doc.pack) return true;
    const owner = CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
    if ((doc.ownership.default ?? 0) >= owner) return false;
    const author = doc._source.author;
    return !!author && !!game.users.get(author)?.isGM;
}

/**
 * Whether the GM may run the macro, without a GM approving it each time,
 * for a player's change to an actor's items (config its owners can
 * write): it's trusted (`isTrustedMacro`) and has the flag
 * `ALLOW_FROM_ACTOR_ITEMS`, which only its owners, so only GMs, can set.
 */
export function allowsActorItems(macro: Macro): boolean {
    const flags = macroDocument(macro).flags?.[CONSTANTS.MODULE_ID];
    return flags?.[ALLOW_FROM_ACTOR_ITEMS] === true && isTrustedMacro(macro);
}

/** Run a macro with extra variables in its scope; resolves to what it returns. */
export async function executeMacro(
    macro: Macro,
    scope: Record<string, unknown>,
): Promise<unknown> {
    return macroDocument(macro).execute(scope);
}
