import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
    createEmbeddedOnce,
    deleteByUuids,
    deleteEmbedded,
    deleteMadeFor,
    documentsMadeFor,
    hiddenFromUser,
    madeFor,
    remarkMadeFor,
    tokenUpdateTouchesActor,
    updateDocument,
    updateEmbedded,
    updateTouchesFlags,
} from "../../foundry/documents";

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

describe("createEmbeddedOnce with an origin", () => {
    const id = "abc0000000000000";
    const origin = {
        store: "actor:Actor.a",
        item: "i1",
        event: "e1",
        action: "a1",
    };
    const mark = (flags: Record<string, unknown>) => ({
        uuid: `Actor.a.Item.${id}`,
        flags: { "downtime-dnd5e": flags },
    });

    it("marks what it creates with the origin", async () => {
        const actor = fakeActor();
        await createEmbeddedOnce(actor, "Item", {}, id, origin);
        expect(actor.getEmbeddedDocument("Item", id)?.flags).toEqual({
            "downtime-dnd5e": { createdOnce: id, createdFor: origin },
        });
    });

    it("reuses a document only if it was made for the same origin", async () => {
        const other = fakeActor({
            [id]: mark({
                createdOnce: id,
                createdFor: { ...origin, action: "a2" },
            }),
        });
        expect(
            await createEmbeddedOnce(other, "Item", {}, id, origin),
        ).toBeNull();
        const same = fakeActor({
            [id]: mark({ createdOnce: id, createdFor: origin }),
        });
        expect(await createEmbeddedOnce(same, "Item", {}, id, origin)).toEqual([
            `Actor.a.Item.${id}`,
        ]);
        expect(same.creates + other.creates).toBe(0);
    });

    it("reuses one made before origins were marked", async () => {
        const actor = fakeActor({ [id]: mark({ createdOnce: id }) });
        expect(await createEmbeddedOnce(actor, "Item", {}, id, origin)).toEqual(
            [`Actor.a.Item.${id}`],
        );
        expect(actor.creates).toBe(0);
    });
});

interface Doc {
    id: string;
    uuid: string;
    documentName: string;
    parent: Doc | null;
    flags?: Record<string, Record<string, unknown>>;
    deleteEmbeddedDocuments?: (type: string, ids: string[]) => Promise<unknown>;
    delete?: () => Promise<unknown>;
    update?: (data: Record<string, unknown>) => Promise<unknown>;
    updateSource?: () => object;
}

describe("documents made for a milestone action", () => {
    const origin = {
        store: "actor:Actor.a",
        item: "i1",
        event: "e1",
        action: "a1",
    };
    const actor = (uuid: string): Doc => ({
        id: uuid.split(".").pop()!,
        uuid,
        documentName: "Actor",
        parent: null,
    });
    const embedded = (
        parent: Doc,
        id: string,
        flags?: Record<string, unknown>,
    ): Doc => ({
        id,
        uuid: `${parent.uuid}.Item.${id}`,
        documentName: "Item",
        parent,
        ...(flags && { flags: { "downtime-dnd5e": flags } }),
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    describe("madeFor", () => {
        const alice = actor("Actor.a");
        it("matches an origin mark exactly", () => {
            const doc = embedded(alice, "x", {
                createdOnce: "x",
                createdFor: origin,
            });
            expect(madeFor(doc, origin, null)).toBe(true);
            expect(madeFor(doc, { ...origin, event: "e2" }, "Actor.a")).toBe(
                false,
            );
            expect(madeFor(doc, { ...origin, extra: "1" }, "Actor.a")).toBe(
                false,
            );
        });

        it("takes an older mark only inside the owner", () => {
            const doc = embedded(alice, "x", { createdOnce: "x" });
            expect(madeFor(doc, origin, "Actor.a")).toBe(true);
            expect(madeFor(doc, origin, "Actor.b")).toBe(false);
            expect(madeFor(doc, origin, null)).toBe(false);
            // Marked with another document's id: copied, not made here.
            expect(
                madeFor(
                    embedded(alice, "y", { createdOnce: "x" }),
                    origin,
                    "Actor.a",
                ),
            ).toBe(false);
        });

        it("never takes an unmarked or standalone document", () => {
            expect(madeFor(embedded(alice, "x"), origin, "Actor.a")).toBe(
                false,
            );
            const standalone = {
                ...actor("Actor.z"),
                flags: { "downtime-dnd5e": { createdFor: origin } },
            };
            expect(madeFor(standalone, origin, "Actor.z")).toBe(false);
        });
    });

    it("deleteMadeFor deletes only those, and lists the ones it kept", async () => {
        const deleted: string[][] = [];
        const alice: Doc = {
            ...actor("Actor.a"),
            deleteEmbeddedDocuments: async (_type, ids) => {
                deleted.push(ids);
                return ids.map((id) => ({ id }));
            },
        };
        const ours = embedded(alice, "x", { createdFor: origin });
        const old = embedded(alice, "y", { createdOnce: "y" });
        const theirs = embedded(alice, "z");
        const standalone: Doc = {
            ...actor("Actor.s"),
            flags: { "downtime-dnd5e": { createdFor: origin } },
            delete: async () => void deleted.push(["standalone"]),
        };
        const docs = new Map(
            [ours, old, theirs, standalone].map((doc) => [doc.uuid, doc]),
        );
        vi.stubGlobal("fromUuid", async (uuid: string) => {
            if (uuid === "bad") throw new Error("not a uuid");
            return docs.get(uuid) ?? null;
        });
        const kept = await deleteMadeFor(
            [
                ours.uuid,
                old.uuid,
                theirs.uuid,
                standalone.uuid,
                "Actor.a.Item.gone",
                "bad",
            ],
            origin,
            "Actor.a",
        );
        expect(kept).toEqual({
            kept: [theirs.uuid, standalone.uuid],
            refused: [],
        });
        expect(deleted).toEqual([["x", "y"]]);
    });

    it("deleteMadeFor and deleteByUuids list what Foundry skipped deleting", async () => {
        // Foundry leaves a vetoed document out of what it deleted.
        const alice: Doc = {
            ...actor("Actor.a"),
            deleteEmbeddedDocuments: async (_type, ids) =>
                ids.filter((id) => id !== "vetoed").map((id) => ({ id })),
        };
        const ours = embedded(alice, "x", { createdFor: origin });
        const vetoed = embedded(alice, "vetoed", { createdFor: origin });
        const docs = new Map([ours, vetoed].map((doc) => [doc.uuid, doc]));
        vi.stubGlobal(
            "fromUuid",
            async (uuid: string) => docs.get(uuid) ?? null,
        );
        expect(
            await deleteMadeFor([...docs.keys()], origin, "Actor.a"),
        ).toEqual({ kept: [], refused: [vetoed.uuid] });

        // A standalone document a hook kept, with what's inside it.
        const kept: Doc = {
            ...actor("Actor.k"),
            delete: async () => undefined,
        };
        const inside = embedded(kept, "i");
        const gone: Doc = { ...actor("Actor.g"), delete: async () => gone };
        for (const doc of [kept, inside, gone]) docs.set(doc.uuid, doc);
        expect(await deleteByUuids([...docs.keys(), "Actor.none"])).toEqual([
            vetoed.uuid,
            kept.uuid,
            inside.uuid,
        ]);
    });

    it("remarkMadeFor moves the mark of documents made for the old origin", async () => {
        const to = { ...origin, store: "actor:Actor.b", item: "i2" };
        const updates: Record<string, unknown> = {};
        const updatable = (doc: Doc): Doc => ({
            ...doc,
            update: async (data) => {
                updates[doc.id] = data;
                return doc;
            },
        });
        const alice = actor("Actor.a");
        const ours = updatable(embedded(alice, "x", { createdFor: origin }));
        const old = updatable(embedded(alice, "y", { createdOnce: "y" }));
        const other = updatable(
            embedded(alice, "z", { createdFor: { ...origin, action: "a2" } }),
        );
        const elsewhere = updatable(
            embedded(actor("Actor.c"), "w", { createdOnce: "w" }),
        );
        const docs = new Map(
            [ours, old, other, elsewhere].map((doc) => [doc.uuid, doc]),
        );
        vi.stubGlobal(
            "fromUuid",
            async (uuid: string) => docs.get(uuid) ?? null,
        );
        vi.stubGlobal("foundry", {
            data: {
                operators: {
                    ForcedReplacement: {
                        create: (value: unknown) => ({ replaced: value }),
                    },
                },
            },
        });
        const path = "flags.downtime-dnd5e.createdFor";
        await remarkMadeFor([...docs.keys()], origin, to, "Actor.a");
        expect(updates).toEqual({
            x: { [path]: { replaced: to } },
            y: { [path]: { replaced: to } },
        });

        // From the world's history (no owner): older marks show no action,
        // so only documents marked with the old origin.
        for (const key of Object.keys(updates)) delete updates[key];
        await remarkMadeFor([...docs.keys()], origin, to, null);
        expect(Object.keys(updates)).toEqual(["x"]);
    });

    it("remarkMadeFor lists the documents whose update Foundry skipped", async () => {
        const to = { ...origin, store: "actor:Actor.b", item: "i2" };
        const alice = actor("Actor.a");
        const saved: Doc = {
            ...embedded(alice, "x", { createdFor: origin }),
            update: async () => saved,
        };
        // Foundry gives back nothing for a vetoed update, which would change something.
        const vetoed: Doc = {
            ...embedded(alice, "y", { createdFor: origin }),
            update: async () => undefined,
            updateSource: () => ({ flags: {} }),
        };
        const docs = new Map([saved, vetoed].map((doc) => [doc.uuid, doc]));
        vi.stubGlobal(
            "fromUuid",
            async (uuid: string) => docs.get(uuid) ?? null,
        );
        vi.stubGlobal("foundry", {
            data: {
                operators: {
                    ForcedReplacement: { create: (value: unknown) => value },
                },
            },
        });
        expect(
            await remarkMadeFor([...docs.keys()], origin, to, "Actor.a"),
        ).toEqual([vetoed.uuid]);
    });

    it("deleteMadeFor for the world's history takes older marks anywhere, never standalone documents", async () => {
        const deleted: string[] = [];
        const parent = (uuid: string): Doc => ({
            ...actor(uuid),
            deleteEmbeddedDocuments: async (_type, ids) => {
                deleted.push(...ids);
                return ids.map((id) => ({ id }));
            },
        });
        const old = embedded(parent("Actor.c"), "w", { createdOnce: "w" });
        const ours = embedded(parent("Actor.a"), "x", { createdFor: origin });
        const theirs = embedded(parent("Actor.a"), "y", {
            createdFor: { ...origin, action: "a2" },
        });
        const unmarked = embedded(parent("Actor.a"), "z");
        const standalone: Doc = {
            ...actor("Actor.bob"),
            flags: { "downtime-dnd5e": { createdOnce: "bob" } },
            delete: async () => void deleted.push("Actor.bob"),
        };
        const docs = new Map(
            [old, ours, theirs, unmarked, standalone].map((doc) => [
                doc.uuid,
                doc,
            ]),
        );
        vi.stubGlobal(
            "fromUuid",
            async (uuid: string) => docs.get(uuid) ?? null,
        );
        const kept = await deleteMadeFor([...docs.keys()], origin, null, true);
        expect(deleted.sort()).toEqual(["w", "x"]);
        expect(kept).toEqual({
            kept: [theirs.uuid, unmarked.uuid, standalone.uuid],
            refused: [],
        });
    });

    it("documentsMadeFor lists those made for the origin", async () => {
        const alice = actor("Actor.a");
        const ours = embedded(alice, "x", { createdFor: origin });
        const old = embedded(alice, "y", { createdOnce: "y" });
        const elsewhere = embedded(actor("Actor.c"), "w", { createdOnce: "w" });
        const docs = new Map(
            [ours, old, elsewhere].map((doc) => [doc.uuid, doc]),
        );
        vi.stubGlobal("fromUuid", async (uuid: string) => {
            if (uuid === "bad") throw new Error("not a uuid");
            return docs.get(uuid) ?? null;
        });
        expect(
            await documentsMadeFor(
                [...docs.keys(), "Actor.bob", "bad"],
                origin,
                "Actor.a",
            ),
        ).toEqual([ours.uuid, old.uuid]);
    });
});

describe("hiddenFromUser", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("is whether the user can't observe it; false if it doesn't exist", async () => {
        const levels: Record<string, number> = { seen: 2, limited: 1 };
        vi.stubGlobal("game", {
            users: { get: (id: string) => (id === "u" ? { id } : undefined) },
        });
        vi.stubGlobal("fromUuid", async (uuid: string) =>
            uuid in levels || uuid === "hidden"
                ? {
                      testUserPermission: (
                          _user: unknown,
                          permission: string,
                      ) =>
                          permission === "OBSERVER" && (levels[uuid] ?? 0) >= 2,
                  }
                : null,
        );
        expect(await hiddenFromUser("seen", "u")).toBe(false);
        expect(await hiddenFromUser("limited", "u")).toBe(true);
        expect(await hiddenFromUser("hidden", "u")).toBe(true);
        expect(await hiddenFromUser("seen", "unknown-user")).toBe(true);
        expect(await hiddenFromUser("gone", "u")).toBe(false);
    });
});

describe("tokenUpdateTouchesActor", () => {
    it("ignores moves and the like, not delta or actor changes", () => {
        expect(tokenUpdateTouchesActor({ _id: "t", x: 100, y: 200 })).toBe(
            false,
        );
        expect(tokenUpdateTouchesActor({ hidden: true })).toBe(false);
        expect(tokenUpdateTouchesActor({ delta: { system: { hp: 3 } } })).toBe(
            true,
        );
        expect(tokenUpdateTouchesActor({ actorLink: false })).toBe(true);
        expect(tokenUpdateTouchesActor({ actorId: "b" })).toBe(true);
        expect(tokenUpdateTouchesActor(undefined)).toBe(true);
    });
});

describe("updateTouchesFlags", () => {
    const scope = "downtime-dnd5e";
    it("counts the scope's flags and the name only", () => {
        expect(updateTouchesFlags({ system: { hp: 3 } }, scope)).toBe(false);
        expect(updateTouchesFlags({ flags: { other: { a: 1 } } }, scope)).toBe(
            false,
        );
        expect(
            updateTouchesFlags({ flags: { [scope]: { a: 1 } } }, scope),
        ).toBe(true);
        expect(
            updateTouchesFlags({ flags: { [`-=${scope}`]: null } }, scope),
        ).toBe(true);
        expect(updateTouchesFlags({ name: "Bo" }, scope)).toBe(true);
    });

    it("looks into a token's delta, and counts switching actor", () => {
        expect(updateTouchesFlags({ x: 5, delta: { system: {} } }, scope)).toBe(
            false,
        );
        expect(
            updateTouchesFlags({ delta: { flags: { [scope]: {} } } }, scope),
        ).toBe(true);
        expect(updateTouchesFlags({ actorId: "b" }, scope)).toBe(true);
        expect(updateTouchesFlags(null, scope)).toBe(true);
    });
});

/**
 * A document as Foundry's client backend treats an update: `update`
 * resolves to the document if saved, undefined if skipped (vetoed or
 * invalid) or if it changes nothing; `updateSource` dry runs it.
 */
function fakeDocument(
    id: string,
    outcome: "saved" | "vetoed" | "invalid" | "unchanged",
) {
    const doc = {
        id,
        update: async () => (outcome === "saved" ? doc : undefined),
        updateSource: (changes: Record<string, unknown>) => {
            if (outcome === "invalid") throw new Error("validation errors");
            const { _id, ...rest } = changes;
            return outcome === "unchanged" ? {} : rest;
        },
    };
    return doc;
}

describe("updateDocument", () => {
    const data = { "flags.downtime-dnd5e.store.order": ["a"] };

    it("tells a skipped update from one that changes nothing", async () => {
        expect(await updateDocument(fakeDocument("a", "saved"), data)).toBe(
            true,
        );
        expect(await updateDocument(fakeDocument("a", "unchanged"), data)).toBe(
            true,
        );
        expect(await updateDocument(fakeDocument("a", "vetoed"), data)).toBe(
            false,
        );
        expect(await updateDocument(fakeDocument("a", "invalid"), data)).toBe(
            false,
        );
    });
});

describe("updateEmbedded and deleteEmbedded", () => {
    /** Pages by id; each page's id says what Foundry does with its update. */
    function fakeParent(pages: ReturnType<typeof fakeDocument>[]) {
        const byId = new Map(pages.map((p) => [p.id, p]));
        return {
            getEmbeddedDocument: (_type: string, id: string) => byId.get(id),
            // Foundry leaves out a page whose update it skipped or that
            // changes nothing.
            updateEmbeddedDocuments: async (
                _type: string,
                updates: { _id: string }[],
            ) =>
                updates.flatMap(({ _id }) =>
                    _id === "saved" ? [byId.get(_id)!] : [],
                ),
            // A vetoed page is left out of what was deleted.
            deleteEmbeddedDocuments: async (_type: string, ids: string[]) =>
                ids.flatMap((id) => (id === "vetoed" ? [] : [byId.get(id)!])),
        };
    }
    const page = (id: Parameters<typeof fakeDocument>[1]) =>
        fakeDocument(id, id);
    const update = (id: string) => ({ _id: id, name: "Renamed" });

    it("is false only if a page's update was skipped", async () => {
        const parent = fakeParent([
            page("saved"),
            page("unchanged"),
            page("vetoed"),
            page("invalid"),
        ]);
        expect(
            await updateEmbedded(parent, "JournalEntryPage", [
                update("saved"),
                update("unchanged"),
            ]),
        ).toBe(true);
        expect(
            await updateEmbedded(parent, "JournalEntryPage", [
                update("saved"),
                update("vetoed"),
            ]),
        ).toBe(false);
        expect(
            await updateEmbedded(parent, "JournalEntryPage", [
                update("invalid"),
            ]),
        ).toBe(false);
    });

    it("is false if a page wasn't deleted", async () => {
        const parent = fakeParent([page("saved"), page("vetoed")]);
        expect(
            await deleteEmbedded(parent, "JournalEntryPage", ["saved"]),
        ).toBe(true);
        expect(
            await deleteEmbedded(parent, "JournalEntryPage", [
                "saved",
                "vetoed",
            ]),
        ).toBe(false);
    });
});
