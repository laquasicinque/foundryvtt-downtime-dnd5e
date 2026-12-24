import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { item } from "../helpers/fixtures";
import { encodeTrackedItem } from "../../model/storage/storage";
import type { TrackedItemData } from "../../types/data";

interface FakePage {
    id: string;
    sort: number;
    flags: Record<string, Record<string, unknown>>;
}

interface FakeJournal {
    id: string;
    pages: FakePage[];
    flags: Record<string, Record<string, unknown>>;
}

/** Just enough of a world: its settings and (maybe) the world journal. */
const world = vi.hoisted(() => ({
    journal: null as FakeJournal | null,
    settings: {} as Record<string, unknown>,
    deleted: [] as string[],
    updated: [] as Record<string, unknown>[],
    created: [] as object[],
    /** Document updates (actor flags, the journal itself). */
    documentUpdates: [] as Record<string, unknown>[],
    /** A write Foundry skips (a hook vetoed it, or its data was invalid). */
    skip: null as "delete" | "update" | "create" | "document" | null,
    actors: {} as Record<string, unknown>,
}));

vi.mock("../../foundry/journals", () => ({
    journalById: (id: string) =>
        world.journal?.id === id ? world.journal : null,
    findJournal: (test: (j: FakeJournal) => boolean) =>
        world.journal && test(world.journal) ? world.journal : null,
    journalPages: (journal: FakeJournal) => [...journal.pages],
    journalFlag: (journal: FakeJournal, scope: string, key: string) =>
        journal.flags[scope]?.[key],
    createJournal: async (data: object) => {
        world.journal = { id: "journal", pages: [], flags: {}, ...data };
        return world.journal;
    },
    ownership: (level: string) => ({ default: level }),
}));
vi.mock("../../foundry/settings", () => ({
    getSetting: (key: string) => world.settings[key],
    setSetting: async (key: string, value: unknown) => {
        world.settings[key] = value;
    },
}));
vi.mock("../../foundry/documents", () => ({
    modifiedTime: () => 0,
    inLockedCompendium: () => false,
    deleteInUpdate: (update: Record<string, unknown>, path: string) => {
        update[path] = "<deleted>";
    },
    replaceInUpdate: (
        update: Record<string, unknown>,
        path: string,
        value: unknown,
    ) => {
        update[path] = value;
    },
    deleteEmbedded: async (_journal: unknown, _type: string, ids: string[]) => {
        if (world.skip === "delete") return false;
        world.deleted.push(...ids);
        return true;
    },
    updateEmbedded: async (
        _journal: unknown,
        _type: string,
        updates: Record<string, unknown>[],
    ) => {
        if (world.skip === "update") return false;
        world.updated.push(...updates);
        return true;
    },
    createEmbedded: async (
        _journal: unknown,
        _type: string,
        data: object[],
    ) => {
        // Foundry leaves a skipped document out of what it created.
        const created = world.skip === "create" ? data.slice(1) : data;
        world.created.push(...created);
        return created.map((_, i) => `JournalEntry.journal.Page.new${i}`);
    },
    updateDocument: async (
        _document: unknown,
        data: Record<string, unknown>,
    ) => {
        if (world.skip === "document") return false;
        world.documentUpdates.push(data);
        return true;
    },
}));
vi.mock("../../foundry/actors", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../foundry/actors")>()),
    actorFromUuid: async (uuid: string) => world.actors[uuid] ?? null,
    baseActor: () => null,
    worldActors: () => Object.values(world.actors),
}));
vi.mock("../../foundry/utils", () => ({
    randomId: () => "random",
    getProperty: (object: object, path: string) =>
        path
            .split(".")
            .reduce<unknown>(
                (value, key) =>
                    (value as Record<string, unknown> | undefined)?.[key],
                object,
            ),
}));
vi.mock("../../foundry/i18n", () => ({
    localize: (key: string) => key,
    localizeText: (text: unknown) => String(text),
}));
vi.mock("../../runtime/relay", () => ({
    runExclusive: (job: () => Promise<unknown>) => job(),
}));

const { foundryStores, worldPageEntries } =
    await import("../../runtime/stores");

const WORLD = { kind: "WORLD" } as const;

const page = (id: string, sort: number, data: TrackedItemData): FakePage => ({
    id,
    sort,
    flags: { "downtime-dnd5e": { item: encodeTrackedItem(data) } },
});

function useJournal(pages: FakePage[]): FakeJournal {
    world.journal = {
        id: "journal",
        pages,
        flags: { "downtime-dnd5e": { worldStore: { categories: [] } } },
    };
    world.settings.worldJournalId = "journal";
    return world.journal;
}

beforeEach(() => {
    world.journal = null;
    world.settings = {};
    world.deleted = [];
    world.updated = [];
    world.created = [];
    world.documentUpdates = [];
    world.skip = null;
    world.actors = {};
});

describe("world store pages", () => {
    const names = async () =>
        (await foundryStores.load(WORLD))!.items.map((i) => i.name);

    it("picks the first page by sort to hold an item, then the lower page id", async () => {
        const journal = useJournal([
            page("pD", 400, item({ id: "z", name: "From D" })),
            page("pB", 100, item({ id: "x", name: "From B" })),
            page("pY", 200, item({ id: "y" })),
            page("pA", 300, item({ id: "x", name: "From A" })),
            page("pC", 400, item({ id: "z", name: "From C" })),
        ]);
        // Grouped at the first claimant's place.
        expect(
            worldPageEntries(journal as never).map((e) => e.page.id),
        ).toEqual(["pB", "pA", "pY", "pC", "pD"]);
        expect(await names()).toEqual([
            "From B",
            "Train Smith's Tools",
            "From C",
        ]);
    });

    it("re-sorts every page claiming an item, keeping the one holding it first", async () => {
        const journal = useJournal([
            page("pB", 100, item({ id: "x", name: "From B" })),
            page("pY", 200, item({ id: "y" })),
            page("pA", 300, item({ id: "x", name: "From A" })),
        ]);
        await foundryStores.commit(WORLD, {
            items: [],
            order: ["y", "x"],
            categories: null,
        });
        expect(world.updated).toEqual([
            { _id: "pB", sort: 200 },
            { _id: "pA", sort: 201 },
            { _id: "pY", sort: 100 },
        ]);
        // Once saved, the same page holds x, ahead of a lower page id.
        for (const update of world.updated)
            journal.pages.find((p) => p.id === update._id)!.sort =
                update.sort as number;
        expect(await names()).toEqual(["Train Smith's Tools", "From B"]);

        // Already in place: nothing to re-sort.
        world.updated = [];
        await foundryStores.commit(WORLD, {
            items: [],
            order: ["y", "x"],
            categories: null,
        });
        expect(world.updated).toEqual([]);
    });

    it("deletes every page claiming an item", async () => {
        const x = item({ id: "x" });
        useJournal([
            page("pB", 100, x),
            page("pY", 200, item({ id: "y" })),
            page("pA", 300, x),
        ]);
        await foundryStores.commit(WORLD, {
            items: [{ before: x, after: null }],
            order: ["y"],
            categories: null,
        });
        expect(world.deleted).toEqual(["pB", "pA"]);
        expect(world.updated).toEqual([{ _id: "pY", sort: 100 }]);
    });

    it("never creates the world journal ahead of unmigrated V1 data", async () => {
        world.settings.activities = [{ name: "V1 item" }];
        const loaded = await foundryStores.load(WORLD);
        expect(loaded!.readOnly).toEqual({
            key: "downtime-dnd5e.Error.WorldNotMigrated",
        });
        await expect(
            foundryStores.commit(WORLD, {
                items: [{ before: null, after: item({ id: "new" }) }],
                order: null,
                categories: null,
            }),
        ).rejects.toMatchObject({ code: "LOCKED" });
        expect(world.journal).toBeNull();

        // Without V1 data, the first write creates it.
        world.settings.activities = [];
        expect((await foundryStores.load(WORLD))!.readOnly).toBeUndefined();
        await foundryStores.commit(WORLD, {
            items: [{ before: null, after: item({ id: "new" }) }],
            order: null,
            categories: null,
        });
        expect(world.journal).not.toBeNull();
    });
});

describe("writes Foundry skipped", () => {
    const skippedWrite = {
        code: "FAILED",
        text: { key: "downtime-dnd5e.Error.StoreWriteSkipped" },
    };

    function useActor(
        uuid: string,
        isToken: boolean,
        stored?: TrackedItemData,
    ) {
        const flags = stored
            ? {
                  "downtime-dnd5e": {
                      [isToken ? "tokenStore" : "store"]: {
                          schemaVersion: 3,
                          items: { [stored.id]: encodeTrackedItem(stored) },
                          order: [stored.id],
                          categories: [],
                      },
                  },
              }
            : {};
        world.actors[uuid] = {
            uuid,
            name: "Alice",
            isToken,
            flags,
            ...(isToken && { token: { delta: { flags } } }),
        };
        return { kind: "ACTOR", actorUuid: uuid } as const;
    }

    it("fails an actor store write a hook vetoed", async () => {
        const x = item({ id: "x" });
        const store = useActor("Actor.alice", false, x);
        const commit = {
            items: [{ before: x, after: { ...x, name: "Renamed" } }],
            order: null,
            categories: null,
        };
        world.skip = "document";
        await expect(foundryStores.commit(store, commit)).rejects.toMatchObject(
            skippedWrite,
        );
        world.skip = null;
        await foundryStores.commit(store, commit);
        expect(world.documentUpdates).toHaveLength(1);
    });

    it("fails an unlinked token's first write a hook vetoed", async () => {
        const store = useActor("Scene.s.Token.t.Actor.alice", true);
        world.skip = "document";
        await expect(
            foundryStores.commit(store, {
                items: [{ before: null, after: item({ id: "new" }) }],
                order: null,
                categories: null,
            }),
        ).rejects.toMatchObject(skippedWrite);
    });

    it("fails a world write with a skipped page, and goes no further", async () => {
        const x = item({ id: "x" });
        const y = item({ id: "y" });
        const commit = {
            items: [
                { before: x, after: null },
                { before: y, after: { ...y, name: "Renamed" } },
                { before: null, after: item({ id: "new" }) },
            ],
            order: null,
            categories: [],
        };
        const attempt = async (skip: typeof world.skip) => {
            useJournal([page("pX", 100, x), page("pY", 200, y)]);
            world.skip = skip;
            world.deleted = [];
            world.updated = [];
            world.created = [];
            world.documentUpdates = [];
            await expect(
                foundryStores.commit(WORLD, commit),
            ).rejects.toMatchObject(skippedWrite);
        };

        await attempt("delete");
        expect([world.updated, world.created]).toEqual([[], []]);
        await attempt("update");
        expect(world.deleted).toEqual(["pX"]);
        expect(world.created).toEqual([]);
        await attempt("create");
        expect(world.documentUpdates).toEqual([]);
        await attempt("document");
        expect(world.created).toHaveLength(1);
    });
});

describe("finding an item by id", () => {
    it("lists the world and the world actors whose stores have it", async () => {
        const rep = item({ id: "rep" });
        useJournal([page("pR", 100, rep)]);
        const stored = (items: TrackedItemData[]) => ({
            "downtime-dnd5e": {
                store: {
                    schemaVersion: 3,
                    items: Object.fromEntries(
                        items.map((i) => [i.id, encodeTrackedItem(i)]),
                    ),
                    order: items.map((i) => i.id),
                    categories: [],
                },
            },
        });
        world.actors = {
            "Actor.alice": {
                uuid: "Actor.alice",
                name: "Alice",
                flags: stored([rep]),
            },
            "Actor.bob": {
                uuid: "Actor.bob",
                name: "Bob",
                flags: stored([item({ id: "other" })]),
            },
            "Actor.carol": { uuid: "Actor.carol", name: "Carol", flags: {} },
        };
        expect(await foundryStores.storesWith!("rep")).toEqual([
            WORLD,
            { kind: "ACTOR", actorUuid: "Actor.alice" },
        ]);
        expect(await foundryStores.storesWith!("none")).toEqual([]);
    });
});
