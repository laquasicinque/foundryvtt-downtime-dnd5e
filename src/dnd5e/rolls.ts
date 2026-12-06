/** dnd5e checks, and capturing the chat message dnd5e would post for them. */
import { offHook, onHook } from "../foundry/hooks";
import type { RollLike, RollMarker } from "../types/rolls";
import type { RollMessageConfig } from "../types/rolls";
import { type Actor, actorDocument } from "../foundry/actors";
import { createChatMessage } from "../foundry/chat";
import type { Item } from "../foundry/items";
import { Logger } from "../foundry/Logger";
import { randomId } from "../foundry/utils";
import { toolDocument } from "./actors";
import type { AbilityKey, SkillKey } from "./config";

type Rolls = Promise<RollLike[] | null>;

const target = (dc: number | null) => (dc === null ? {} : { target: dc });

export function rollAbilityCheck(
    actor: Actor,
    ability: AbilityKey,
    dc: number | null,
    marker: RollMarker,
): Rolls {
    return actorDocument(actor).rollAbilityCheck({
        ability,
        ...target(dc),
        ...marker,
    });
}

export function rollSkillCheck(
    actor: Actor,
    skill: SkillKey,
    dc: number | null,
    marker: RollMarker,
): Rolls {
    return actorDocument(actor).rollSkill({ skill, ...target(dc), ...marker });
}

/** The tool item's own check (its ability, bonus and proficiency). */
export function rollToolItemCheck(
    item: Item,
    dc: number | null,
    marker: RollMarker,
): Rolls {
    return toolDocument(item).rollToolCheck({ ...target(dc), ...marker });
}

/** Resolve `@` references in a formula against roll data (missing ones become 0). */
export function replaceFormulaData(
    formula: string,
    data: Record<string, unknown>,
): string {
    return CONFIG.Dice.BasicRoll.replaceFormulaData(formula, data, {
        missing: "0",
    });
}

/** Whether a dnd5e roll's `subject` is `actor`, or an activity or item of it. */
function isRollOf(subject: unknown, actor: Actor): boolean {
    if (!subject || typeof subject !== "object") return false;
    const doc = actorDocument(actor);
    return subject === doc || (subject as { actor?: unknown }).actor === doc;
}

/** Roll messages a fallback capture has held back (see `captureRollMessage`). */
const heldMessages = new WeakSet<RollMessageConfig>();

/** Data dnd5e prepared for a message it didn't post (`BasicRoll.toMessage`). */
const isPreparedMessage = (data: RollMessageConfig["data"]) =>
    Array.isArray(data?.rolls);

/**
 * Undo `create: false` on a held-back roll that turned out not to be the
 * downtime roll: dnd5e posts the message itself if it hasn't read `create`
 * yet; otherwise we post the data it prepared (`BasicRoll.buildPost` prepares
 * it within microtasks of reading `create`, so one task later it's there).
 */
async function release(message: RollMessageConfig): Promise<void> {
    try {
        message.create = true;
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (message.data && isPreparedMessage(message.data))
            await createChatMessage(message.data);
    } catch (error) {
        Logger.error("Couldn't post a roll's chat message", false, error);
    }
}

/**
 * Run `fn`, a roll by `actor`, with its dnd5e roll message captured so the
 * downtime card can carry the roll instead (with `create: false`, dnd5e
 * prepares the message data rather than posting it). `fn` gets a marker to
 * spread into the dnd5e roll config; only the roll carrying it is captured,
 * and every other roll posts as usual.
 *
 * `rollOf` is the fallback for rolls that may not carry the marker (other
 * modules' activity adapters): the actor's rolls (subject the actor, or an
 * activity or item of it) are held back until `fn` finishes; the one whose
 * rolls include `rollOf(value)` is captured, and the others are posted after
 * all. Wrap only the roll itself, not pickers before it.
 */
export async function captureRollMessage<T>(
    actor: Actor,
    fn: (marker: RollMarker) => Promise<T>,
    rollOf?: (value: T) => unknown,
): Promise<{ value: T; message: RollMessageConfig | null }> {
    const marker: RollMarker = { downtimeDnd5eRoll: randomId() };
    let captured: RollMessageConfig | null = null;
    /** Fallback candidates: the actor's unmarked rolls that would post, held back meanwhile. */
    const held: { rolls: unknown[]; message: RollMessageConfig }[] = [];
    const id = onHook(
        "dnd5e.postRollConfiguration",
        (rolls, config, _dialog, message) => {
            if (captured) return;
            if (config.downtimeDnd5eRoll === marker.downtimeDnd5eRoll) {
                captured = message;
                message.create = false;
            } else if (
                rollOf &&
                // Not another capture's marked or held roll.
                config.downtimeDnd5eRoll === undefined &&
                !heldMessages.has(message) &&
                message.create !== false &&
                isRollOf(config.subject, actor)
            ) {
                message.create = false;
                heldMessages.add(message);
                held.push({ rolls, message });
            }
        },
    );
    try {
        const value = await fn(marker);
        if (!captured && rollOf) {
            const roll = rollOf(value);
            captured =
                held.find(({ rolls }) => roll != null && rolls.includes(roll))
                    ?.message ?? null;
        }
        return { value, message: captured };
    } finally {
        offHook("dnd5e.postRollConfiguration", id);
        for (const { message } of held)
            if (message !== captured) void release(message);
    }
}
