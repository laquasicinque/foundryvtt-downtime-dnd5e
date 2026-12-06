import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

/** An actor whose store holds one item that can't be read. */
const foundry = vi.hoisted(() => ({
    actor: {
        uuid: "Actor.a",
        name: "Alice",
        flags: {
            store: {
                schemaVersion: 3,
                items: { broken: "not an item" },
                order: ["broken"],
                categories: [],
            },
        },
    },
    /** Whether Foundry makes the next write (false: a hook vetoed it). */
    saves: true,
    deleted: [] as string[],
    /** The actor's V1 data (converting a record marked `bad` fails). */
    v1: null as { items: unknown; categories: unknown } | null,
}));

/** Converting fails on a record that isn't an object, or is marked `bad`. */
function fakeConversion(items: unknown, categories: unknown) {
    const list = (value: unknown) => (Array.isArray(value) ? value : []);
    const fails = (raw: unknown) =>
        typeof raw !== "object" || raw === null || "bad" in raw;
    const failed = [...list(items), ...list(categories)].filter(fails);
    return {
        items: list(items).filter((raw) => !fails(raw)),
        categories: list(categories).filter((raw) => !fails(raw)),
        issues: failed.map(() => ({
            itemId: null,
            issue: { severity: "fatal", path: "items[0]", message: "failed" },
        })),
    };
}

vi.mock("../../foundry/actors", () => ({
    actorFromUuid: async () => foundry.actor,
    worldActors: () => [foundry.actor],
}));
vi.mock("../../foundry/documents", () => ({
    deleteAt: async (_actor: unknown, path: string) => {
        if (!foundry.saves) return false;
        foundry.deleted.push(path);
        return true;
    },
    deleteDocument: async () => foundry.saves,
    replaceInUpdate: () => undefined,
    updateDocument: async () => foundry.saves,
}));
vi.mock("../../foundry/journals", () => ({ ownership: () => ({}) }));
vi.mock("../../foundry/i18n", () => ({
    localize: (key: string) => key,
    localizeText: (text: unknown) => String(text),
}));
vi.mock("../../foundry/notifications", () => ({
    notifyInfo: () => undefined,
    notifyWarn: () => undefined,
}));
vi.mock("../../foundry/settings", () => ({ getSetting: () => [] }));
vi.mock("../../foundry/users", () => ({ isActiveGM: () => true }));
vi.mock("../../foundry/utils", () => ({ randomId: () => "random" }));
vi.mock("../../runtime/migration", () => ({
    actorCollection: () => ({}),
    logIssues: () => 0,
    migrateV1Data: (items: unknown, categories: unknown) =>
        fakeConversion(items, categories),
    ownModuleFlags: (actor: typeof foundry.actor) => actor.flags,
    runMigration: async () => undefined,
    storeFlagKey: () => "store",
    v1ActorData: () => foundry.v1,
    worldHasV1Data: () => false,
}));
vi.mock("../../runtime/relay", () => ({
    runExclusive: (job: () => Promise<unknown>) => job(),
}));
vi.mock("../../runtime/stores", () => ({
    createWorldJournal: async () => undefined,
    getWorldJournal: () => null,
    worldPageEntries: () => [],
}));

const { deleteRawTrackedItem, diagnoseAll } =
    await import("../../runtime/repair");

const store = { kind: "ACTOR", actorUuid: "Actor.a" } as const;

beforeEach(() => {
    foundry.saves = true;
    foundry.deleted = [];
    foundry.v1 = null;
});

describe("repair writes", () => {
    it("delete an item that can't be read", async () => {
        await deleteRawTrackedItem(store, "broken", null);
        expect(foundry.deleted).toEqual([
            "flags.downtime-dnd5e.store.items.broken",
        ]);
    });

    it("tell the GM when Foundry skipped the write", async () => {
        foundry.saves = false;
        await expect(
            deleteRawTrackedItem(store, "broken", null),
        ).rejects.toThrow("downtime-dnd5e.Error.StoreWriteSkipped");
        expect(foundry.deleted).toEqual([]);
    });
});

describe("V1 records converting leaves out", () => {
    const lost = { id: "lost", name: "Lost", bad: true };
    // In the V3 data (unreadable there, but listed as such).
    const inV3 = { id: "broken", name: "Broken", bad: true };
    const records = [{ id: "kept", name: "Kept" }, lost, inV3, "junk"];
    const actorDiagnosis = () =>
        diagnoseAll().find((d) => d.store.kind === "ACTOR")!;

    it("lists those a converted store doesn't have, so they don't vanish", () => {
        foundry.v1 = { items: records, categories: [] };
        const d = actorDiagnosis();
        expect(d.awaitsConversion).toBe(false);
        expect(d.unconverted).toEqual([
            { name: "Lost", reasons: ["failed"], raw: lost },
            {
                name: "downtime-dnd5e.Repair.V1Record",
                reasons: ["failed"],
                raw: "junk",
            },
        ]);
    });

    it("lists every one awaiting conversion would leave out", () => {
        foundry.v1 = { items: records, categories: [] };
        const flags = foundry.actor.flags;
        foundry.actor.flags = {} as typeof flags;
        try {
            const d = actorDiagnosis();
            expect(d.awaitsConversion).toBe(true);
            expect(d.unconverted.map((u) => u.name)).toEqual([
                "Lost",
                "Broken",
                "downtime-dnd5e.Repair.V1Record",
            ]);
        } finally {
            foundry.actor.flags = flags;
        }
    });

    it("lists nothing when every record converts", () => {
        foundry.v1 = { items: [{ id: "kept", name: "Kept" }], categories: [] };
        expect(actorDiagnosis().unconverted).toEqual([]);
    });
});
