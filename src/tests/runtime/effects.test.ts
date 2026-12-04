import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ActionCause } from "../../types/data";

/** What the actor's next embedded creation gives back. */
const foundry = vi.hoisted(() => ({
    created: [] as string[] | null,
    /** What the next deletes keep: not made for the action, or skipped by Foundry. */
    kept: [] as string[],
    refused: [] as string[],
}));

vi.mock("../../foundry/actors", () => ({
    actorFromUuid: async (uuid: string) => ({ uuid, name: "Alice" }),
    hasPlayerOwner: () => true,
}));
vi.mock("../../foundry/chat", () => ({
    createChatMessage: async () => undefined,
    createChatMessageOnce: async () => undefined,
    gmUserIds: () => [],
    speakerFor: () => ({}),
}));
vi.mock("../../foundry/documents", () => ({
    createEmbedded: async () => foundry.created ?? [],
    createEmbeddedOnce: async () => foundry.created,
    deleteByUuids: async () => foundry.refused,
    deleteMadeFor: async () => ({
        kept: foundry.kept,
        refused: foundry.refused,
    }),
    remarkMadeFor: async () => foundry.refused,
    documentData: async (uuid: string) => ({
        documentName: uuid.includes("ActiveEffect") ? "ActiveEffect" : "Item",
        data: { _id: "source", name: "Source", system: { quantity: 1 } },
    }),
}));
vi.mock("../../foundry/i18n", () => ({
    localizeText: (text: unknown) => String(text),
}));
vi.mock("../../foundry/Logger", () => ({
    Logger: { warn: () => undefined },
}));
vi.mock("../../foundry/macros", () => ({
    executeMacro: async () => undefined,
    findMacro: async () => null,
    isTrustedMacro: () => false,
}));
vi.mock("../../foundry/settings", () => ({ getSetting: () => null }));
vi.mock("../../foundry/users", () => ({ currentUser: () => null }));
vi.mock("../../foundry/utils", () => ({
    escapeHTML: (text: string) => text,
    setProperty: () => true,
}));

const { foundryEffects } = await import("../../runtime/effects");
const { CommandError } = await import("../../model/commands/CommandError");

const cause: ActionCause = {
    store: { kind: "ACTOR", actorUuid: "Actor.a" },
    itemId: "item",
    milestoneEventId: "event",
    actionId: "action",
};

/** The FAILED CommandError `run` rejects with, and its text's key. */
async function failure(run: () => Promise<unknown>) {
    try {
        await run();
    } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        const text = error.text;
        return {
            code: error.code,
            key: typeof text === "string" ? text : text.key,
        };
    }
    throw new Error("expected a failure");
}

beforeEach(() => {
    foundry.created = ["Actor.a.Item.made"];
    foundry.kept = [];
    foundry.refused = [];
});

describe("grants and effects", () => {
    it("gives back what they made", async () => {
        await expect(
            foundryEffects.grantItem(
                "Item.source",
                1,
                "Actor.a",
                undefined,
                cause,
            ),
        ).resolves.toEqual(["Actor.a.Item.made"]);
    });

    it("fail when Foundry skips the creation, rather than applying with nothing made", async () => {
        foundry.created = [];
        await expect(
            failure(() =>
                foundryEffects.grantItem(
                    "Item.source",
                    1,
                    "Actor.a",
                    undefined,
                    cause,
                ),
            ),
        ).resolves.toEqual({
            code: "FAILED",
            key: "downtime-dnd5e.Error.StoreWriteSkipped",
        });
        await expect(
            failure(() =>
                foundryEffects.applyEffect(
                    "ActiveEffect.source",
                    "Actor.a",
                    "documentid",
                    cause,
                ),
            ),
        ).resolves.toEqual({
            code: "FAILED",
            key: "downtime-dnd5e.Error.StoreWriteSkipped",
        });
    });

    it("still fail on a document id something else took", async () => {
        foundry.created = null;
        await expect(
            failure(() =>
                foundryEffects.applyEffect(
                    "ActiveEffect.source",
                    "Actor.a",
                    "documentid",
                    cause,
                ),
            ),
        ).resolves.toEqual({
            code: "FAILED",
            key: "downtime-dnd5e.Effect.DocumentIdTaken",
        });
    });
});

describe("deleting and re-marking documents", () => {
    const made = ["Actor.a.Item.made"];
    const moved: ActionCause = { ...cause, itemId: "moved" };

    it("succeed quietly when everything was done", async () => {
        await expect(foundryEffects.deleteDocuments(made)).resolves.toBe(
            undefined,
        );
        await expect(foundryEffects.deleteDocuments(made, cause)).resolves.toBe(
            undefined,
        );
        await expect(
            foundryEffects.remarkDocuments(made, cause, moved),
        ).resolves.toBe(undefined);
    });

    it("fail, naming them, when Foundry skipped some", async () => {
        foundry.refused = made;
        const refused = {
            code: "FAILED",
            key: "downtime-dnd5e.Effect.DeleteRefused",
        };
        await expect(
            failure(() => foundryEffects.deleteDocuments(made)),
        ).resolves.toEqual(refused);
        await expect(
            failure(() => foundryEffects.deleteDocuments(made, cause)),
        ).resolves.toEqual(refused);
        await expect(
            failure(() => foundryEffects.remarkDocuments(made, cause, moved)),
        ).resolves.toEqual({
            code: "FAILED",
            key: "downtime-dnd5e.Effect.RemarkRefused",
        });
    });

    it("tell kept from skipped when a revert leaves both", async () => {
        foundry.kept = ["Actor.a.Item.theirs"];
        await expect(
            failure(() => foundryEffects.deleteDocuments(made, cause)),
        ).resolves.toEqual({
            code: "FAILED",
            key: "downtime-dnd5e.Effect.KeptDocuments",
        });
        foundry.refused = made;
        await expect(
            failure(() => foundryEffects.deleteDocuments(made, cause)),
        ).resolves.toEqual({
            code: "FAILED",
            key: "downtime-dnd5e.Effect.KeptAndRefusedDocuments",
        });
    });
});
