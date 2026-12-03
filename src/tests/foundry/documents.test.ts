import { describe, expect, it } from "vite-plus/test";
import { createEmbeddedOnce } from "../../foundry/documents";

interface FakeDoc {
    uuid: string;
    flags?: Record<string, Record<string, unknown>>;
}

/** Just enough of an actor's embedded collection. */
function fakeActor(existing: Record<string, FakeDoc> = {}) {
    const docs = new Map(Object.entries(existing));
    let creates = 0;
    return {
        get creates() {
            return creates;
        },
        getEmbeddedDocument: (_type: string, id: string) => docs.get(id),
        createEmbeddedDocuments: async (
            _type: string,
            data: { _id: string; flags?: FakeDoc["flags"] }[],
        ) => {
            creates++;
            return data.map((d) => {
                const doc = { uuid: `Actor.a.Item.${d._id}`, flags: d.flags };
                docs.set(d._id, doc);
                return doc;
            });
        },
    };
}

describe("createEmbeddedOnce", () => {
    it("creates the document once, marked with its id", async () => {
        const actor = fakeActor();
        const data = { name: "Sword", flags: { other: { keep: true } } };
        expect(
            await createEmbeddedOnce(actor, "Item", data, "abc0000000000000"),
        ).toEqual(["Actor.a.Item.abc0000000000000"]);
        expect(
            await createEmbeddedOnce(actor, "Item", data, "abc0000000000000"),
        ).toEqual(["Actor.a.Item.abc0000000000000"]);
        expect(actor.creates).toBe(1);
        expect(
            actor.getEmbeddedDocument("Item", "abc0000000000000")?.flags,
        ).toEqual({
            other: { keep: true },
            "downtime-dnd5e": { createdOnce: "abc0000000000000" },
        });
    });

    it("never takes over a document it didn't create", async () => {
        const actor = fakeActor({
            abc0000000000000: { uuid: "Actor.a.Item.abc0000000000000" },
        });
        expect(
            await createEmbeddedOnce(actor, "Item", {}, "abc0000000000000"),
        ).toBeNull();
        expect(actor.creates).toBe(0);
    });
});
