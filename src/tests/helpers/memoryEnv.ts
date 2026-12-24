import type {
    ActionEffects,
    CommandEnv,
    CommandUser,
} from "../../types/commands";
import type { ActorView } from "../../types/actors";
import type { ActionCause } from "../../types/data";
import { readEntry, type EntrySource } from "../../model/storage/compendium";
import { storeKey } from "../../model/storage/stores";
import { t } from "./i18n";
import { counterIds } from "./fixtures";
import type { MemoryBackend } from "./MemoryBackend";

const sameCause = (a: ActionCause | undefined, b: ActionCause) =>
    !!a &&
    storeKey(a.store) === storeKey(b.store) &&
    a.itemId === b.itemId &&
    a.milestoneEventId === b.milestoneEventId &&
    a.actionId === b.actionId;

export interface FakeActor {
    name: string;
    owners: string[];
    view?: ActorView;
}

export function memoryEnv(
    backend: MemoryBackend,
    actors: Record<string, FakeActor> = {},
) {
    const calls: { kind: string; args: unknown[] }[] = [];
    let created = 0;
    const record = (kind: string, ...args: unknown[]) =>
        calls.push({ kind, args });
    /** Documents granted, by uuid, with the action they're marked as made by. */
    const made = new Map<string, ActionCause>();
    const mark = (uuid: string, cause: ActionCause | undefined) => {
        if (cause) made.set(uuid, cause);
        return [uuid];
    };
    /** Documents players can't observe. */
    const hidden = new Set<string>();
    /** Macros allowed to run for players' changes to actors' items. */
    const allowedMacros = new Set<string>();
    /** Compendium entries by uuid, and those players may add themselves. */
    const entries = new Map<string, EntrySource>();
    const forPlayers = new Set<string>();
    const randomId = counterIds("id");

    const effects: ActionEffects = {
        grantItem: async (sourceUuid, quantity, actorUuid, _id, cause) => {
            record("grantItem", sourceUuid, quantity, actorUuid);
            return mark(`${actorUuid}.Item.granted${++created}`, cause);
        },
        applyEffect: async (sourceUuid, actorUuid, _id, cause) => {
            record("applyEffect", sourceUuid, actorUuid);
            return mark(`${actorUuid}.ActiveEffect.applied${++created}`, cause);
        },
        announce: async (message, audience) =>
            void record("announce", message, audience),
        runMacro: async (uuid, ctx) => void record("runMacro", uuid, ctx.undo),
        deleteDocuments: async (uuids) => void record("deleteDocuments", uuids),
        remarkDocuments: async (uuids, from, to) => {
            record("remarkDocuments", uuids, from, to);
            for (const uuid of uuids)
                if (sameCause(made.get(uuid), from)) made.set(uuid, to);
        },
    };

    const env: CommandEnv & {
        calls: typeof calls;
        approval: "AUTO" | "GM";
        made: typeof made;
        hidden: typeof hidden;
        allowedMacros: typeof allowedMacros;
        entries: typeof entries;
        forPlayers: typeof forPlayers;
    } = {
        calls,
        approval: "AUTO",
        made,
        hidden,
        allowedMacros,
        entries,
        forPlayers,
        stores: backend,
        effects,
        actors: {
            exists: async (uuid) => uuid in actors,
            name: async (uuid) => actors[uuid]?.name ?? null,
            isOwner: async (uuid, userId) =>
                actors[uuid]?.owners.includes(userId) ?? false,
            view: async (uuid) => actors[uuid]?.view ?? null,
            rollData: async () => ({}),
        },
        documents: {
            hiddenFrom: async (uuid) => hidden.has(uuid),
            madeFor: async (uuids, cause) =>
                uuids.filter((uuid) => sameCause(made.get(uuid), cause)),
            macroAllowsActorItems: async (uuid) => allowedMacros.has(uuid),
            savedDowntime: async (uuid) => {
                const entry = entries.get(uuid);
                const saved = entry && readEntry(entry, { randomId, t });
                return saved ? { ...saved, modifiedTime: 1_000 } : null;
            },
            playerMayAdd: async (uuid) => forPlayers.has(uuid),
        },
        // Tiny evaluator for tests: @vars, numbers, + - * / ( ) and floor().
        evaluateFormula: (formula, data) =>
            evaluateArithmetic(
                formula.replace(/@(\w+)/g, (_m, name: string) => {
                    const value = data[name];
                    return typeof value === "number" ? String(value) : "0";
                }),
            ),
        approvalDefault: () => env.approval,
        now: () => 5_000,
        randomId,
        t,
    };
    return env;
}

export const player: CommandUser = {
    id: "user-a",
    name: "Player A",
    isGM: false,
};
export const otherPlayer: CommandUser = {
    id: "user-b",
    name: "Player B",
    isGM: false,
};
export const gmUser: CommandUser = {
    id: "user-gm",
    name: "Gamemaster",
    isGM: true,
};

/** Recursive-descent arithmetic: + - * / ( ) floor(). Test-only. */
function evaluateArithmetic(source: string): number {
    const tokens = source.match(/floor|\d+(?:\.\d+)?|[-+*/()]/g) ?? [];
    let pos = 0;
    const peek = () => tokens[pos];
    const next = () => tokens[pos++];
    const factor = (): number => {
        const token = next();
        if (token === "-") return -factor();
        if (token === "(") {
            const value = sum();
            next();
            return value;
        }
        if (token === "floor") {
            next();
            const value = sum();
            next();
            return Math.floor(value);
        }
        return Number(token);
    };
    const product = (): number => {
        let value = factor();
        while (peek() === "*" || peek() === "/")
            value = next() === "*" ? value * factor() : value / factor();
        return value;
    };
    const sum = (): number => {
        let value = product();
        while (peek() === "+" || peek() === "-")
            value = next() === "+" ? value + product() : value - product();
        return value;
    };
    return sum();
}
