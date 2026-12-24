import { describe, expect, it } from "vite-plus/test";
import { parseCommand } from "../../../model/commands/parse";

const transfer = (choices: unknown) =>
    parseCommand({
        type: "TRANSFER",
        store: { kind: "WORLD" },
        dest: { kind: "ACTOR", actorUuid: "Actor.a" },
        mode: "MOVE",
        itemIds: ["a"],
        choices,
    });

describe("parseCommand: TRANSFER choices", () => {
    it("keeps the drop's category (null: uncategorised)", () => {
        expect(transfer({ categoryId: "cat1" })).toMatchObject({
            choices: { categoryId: "cat1" },
        });
        expect(transfer({ categoryId: null })).toMatchObject({
            choices: { categoryId: null },
        });
    });

    it("leaves it out when none was chosen, and rejects non-strings", () => {
        expect(transfer({})).not.toHaveProperty("choices.categoryId");
        expect(() => transfer({ categoryId: 3 })).toThrow();
    });
});

describe("parseCommand: write path", () => {
    const revert = (extra: Record<string, unknown>) =>
        parseCommand({
            type: "REVERT_LATEST",
            store: { kind: "WORLD" },
            itemId: "i1",
            ...extra,
        });

    it("keeps a well-formed commandId and rejects others", () => {
        expect(revert({ commandId: "abcdefghij123456" })).toMatchObject({
            commandId: "abcdefghij123456",
        });
        expect(revert({})).not.toHaveProperty("commandId");
        expect(() => revert({ commandId: "short" })).toThrow();
        expect(() => revert({ commandId: "abcdefghij-12345" })).toThrow();
    });

    it("keeps REVERT_LATEST's expectedEventId", () => {
        expect(revert({ expectedEventId: "e1" })).toMatchObject({
            expectedEventId: "e1",
        });
        expect(revert({})).not.toHaveProperty("expectedEventId");
    });

    it("drops identity, history and set-aside records from UPDATE_ITEM changes", () => {
        const command = parseCommand({
            type: "UPDATE_ITEM",
            store: { kind: "WORLD" },
            itemId: "i1",
            changes: {
                name: "Renamed",
                id: "other",
                schemaVersion: 1,
                history: [],
                quarantine: [],
            },
        });
        expect(command).toMatchObject({ changes: { name: "Renamed" } });
        expect(Object.keys((command as { changes: object }).changes)).toEqual([
            "name",
        ]);
    });
});
