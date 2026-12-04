/** Macros: lookups, creation and execution, and what code outside the compat layer can read from one. */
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
    const doc = uuid ? await fromUuid(uuid) : null;
    const byUuid =
        doc?.documentName === "Macro" ? asMacro(doc as MacroDocument) : null;
    return byUuid ?? (name ? macroByName(name) : null);
}

/**
 * Flag (in the module's scope) marking a document the module made for its
 * samples: which one it is.
 */
export const SAMPLE_FLAG = "sample";

export interface ScriptMacroOptions {
    /** Marked to run for players' changes to actors' items (see `allowsActorItems`). */
    allowFromActorItems?: boolean;
    /**
     * Players' default ownership (Foundry's default: none). A user runs a
     * macro on their own client only with at least limited ownership.
     */
    defaultOwnership?: "LIMITED" | "OBSERVER";
}

/** Create a world script macro; resolves to its uuid. `sample`: see `SAMPLE_FLAG`. */
export async function createScriptMacro(
    data: {
        name: string;
        img: string;
        command: string;
    },
    options: ScriptMacroOptions & { sample?: string } = {},
): Promise<string | null> {
    const flags = {
        ...(options.allowFromActorItems && { [ALLOW_FROM_ACTOR_ITEMS]: true }),
        ...(options.sample && { [SAMPLE_FLAG]: options.sample }),
    };
    const created = await foundry.documents.Macro.create({
        ...data,
        type: "script",
        ...(options.defaultOwnership && {
            ownership: {
                default:
                    CONST.DOCUMENT_OWNERSHIP_LEVELS[options.defaultOwnership],
            },
        }),
        ...(Object.keys(flags).length > 0 && {
            flags: { [CONSTANTS.MODULE_ID]: flags },
        }),
    });
    return created?.uuid ?? null;
}

/**
 * The world macro the module made as its sample `key`: the one marked so
 * (`SAMPLE_FLAG`), else (made before samples were marked) the one named
 * `name` whose script is `command`. null if there's none: a macro that's
 * only named so is someone else's.
 */
export function sampleMacro(
    key: string,
    name: string,
    command: string,
): Macro | null {
    const marked = game.macros.find(
        (macro) => macro.flags?.[CONSTANTS.MODULE_ID]?.[SAMPLE_FLAG] === key,
    );
    if (marked) return asMacro(marked);
    const named = game.macros.getName(name);
    // Foundry stores the script trimmed.
    return named && named.command === command.trim() ? asMacro(named) : null;
}

/**
 * Bring a sample macro the module made (`sampleMacro`) up to how samples
 * are made now: marked as sample `key`, players' default ownership at
 * least `defaultOwnership`, and allowed for actors' items if asked and
 * only if it's trusted (`isTrustedMacro`).
 */
export async function upgradeSampleMacro(
    macro: Macro,
    key: string,
    options: ScriptMacroOptions,
): Promise<void> {
    const doc = macroDocument(macro);
    const flags = doc.flags?.[CONSTANTS.MODULE_ID];
    const scope = `flags.${CONSTANTS.MODULE_ID}`;
    const update: Record<string, unknown> = {};
    if (flags?.[SAMPLE_FLAG] !== key) update[`${scope}.${SAMPLE_FLAG}`] = key;
    if (options.defaultOwnership) {
        const level = CONST.DOCUMENT_OWNERSHIP_LEVELS[options.defaultOwnership];
        if ((doc.ownership.default ?? 0) < level)
            update["ownership.default"] = level;
    }
    if (
        options.allowFromActorItems &&
        flags?.[ALLOW_FROM_ACTOR_ITEMS] !== true &&
        isTrustedMacro(macro)
    )
        update[`${scope}.${ALLOW_FROM_ACTOR_ITEMS}`] = true;
    if (Object.keys(update).length > 0) await doc.update(update);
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
