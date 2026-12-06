import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AnyMethod } from "../../domain/Method";
import type { RollMessageConfig } from "../../types/rolls";

/** What the client posted, and how the next roll and card go. */
const client = vi.hoisted(() => ({
    posted: [] as Record<string, unknown>[],
    message: null as RollMessageConfig | null,
    cardFails: false,
}));

vi.mock("../../dnd5e/rolls", () => ({
    // dnd5e prepared the roll's message without posting it (create: false).
    captureRollMessage: async () => ({
        value: [{ formula: "1d20 + 5", total: 15, d20: { total: 10 } }],
        message: client.message,
    }),
    rollAbilityCheck: async () => null,
    rollSkillCheck: async () => null,
    rollToolItemCheck: async () => null,
}));
vi.mock("../../dnd5e/config", () => ({
    isAbilityKey: () => true,
    isSkillKey: () => true,
    abilityLabel: (key: string) => key,
    skillLabel: (key: string) => key,
    toolLabel: (key: string) => key,
}));
vi.mock("../../foundry/chat", () => ({
    createChatMessage: async (data: Record<string, unknown>) => {
        if (client.cardFails && data.card) throw new Error("no permission");
        client.posted.push(data);
    },
    defaultMessageMode: () => "publicroll",
}));
vi.mock("../../runtime/chatPresenter", () => ({
    chatPresenter: () => ({
        methodUseMessage: async () => ({ card: true }),
    }),
}));
vi.mock("../../foundry/actors", () => ({
    actorFromUuid: async (uuid: string) => ({ uuid, name: "Alice" }),
}));
vi.mock("../../foundry/users", () => ({
    isGM: () => false,
    currentUser: () => ({ id: "user-a" }),
}));
vi.mock("../../foundry/notifications", () => ({ notifyWarn: () => {} }));
vi.mock("../../foundry/i18n", () => ({
    localize: (key: string) => key,
}));
vi.mock("../../foundry/Logger", () => ({
    Logger: { error: () => "" },
}));
vi.mock("../../foundry/hooks", () => ({ callHook: () => true }));
vi.mock("../../foundry/dialogs", () => ({
    pickOne: async () => null,
    promptNumber: async () => null,
}));
vi.mock("../../foundry/macros", () => ({
    executeMacro: async () => undefined,
    findMacro: async () => null,
    isTrustedMacro: () => false,
}));
vi.mock("../../dnd5e/actors", () => ({
    toolActivities: () => [],
    toolItems: () => [],
}));
vi.mock("../../dnd5e/activityAdapters", () => ({
    activityRollOptions: () => [],
}));

const { useMethodInteractive } = await import("../../runtime/methodUse");

const prepared = { rolls: [{ formula: "1d20 + 5" }], flavor: "Athletics" };

/** The item once used (its event isn't needed here). */
const used = { event: () => undefined };

/** A SKILL method of an actor's item, whose use resolves with `use`. */
function skillMethod(
    use: () => Promise<{ item: unknown; eventId: string | null }>,
): AnyMethod {
    const item = {
        id: "item1",
        name: "Training",
        store: { kind: "ACTOR", actorUuid: "Actor.alice" },
        requirements: [],
    };
    return {
        id: "m1",
        kind: "SKILL",
        skill: "ath",
        dc: 10,
        item,
        requirements: [],
        availability: () => ({ state: "AVAILABLE", hints: [] }),
        useWithEvent: use,
    } as unknown as AnyMethod;
}

beforeEach(() => {
    client.posted = [];
    client.message = { create: false, data: prepared };
    client.cardFails = false;
});

describe("a roll whose message the card was to carry", () => {
    it("goes in the card when the use is recorded", async () => {
        await useMethodInteractive(
            skillMethod(async () => ({ item: used, eventId: "e1" })),
            null,
        );
        expect(client.posted).toEqual([{ card: true }]);
    });

    it("is posted on its own when the use fails", async () => {
        const result = await useMethodInteractive(
            skillMethod(async () => {
                throw new Error("The GM refused it");
            }),
            null,
        );
        expect(result).toBeNull();
        expect(client.posted).toEqual([prepared]);
    });

    it("is posted on its own when nothing was recorded", async () => {
        await useMethodInteractive(
            skillMethod(async () => ({ item: used, eventId: null })),
            null,
        );
        expect(client.posted).toEqual([prepared]);
    });

    it("is posted on its own when the card can't be", async () => {
        client.cardFails = true;
        await useMethodInteractive(
            skillMethod(async () => ({ item: used, eventId: "e1" })),
            null,
        );
        expect(client.posted).toEqual([prepared]);
    });

    it("posts nothing when dnd5e prepared no message", async () => {
        client.message = null;
        await useMethodInteractive(
            skillMethod(async () => {
                throw new Error("The GM refused it");
            }),
            null,
        );
        expect(client.posted).toEqual([]);
    });
});
