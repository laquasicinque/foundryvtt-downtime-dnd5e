import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface FakeActor {
    uuid: string;
    name: string;
    flags: Record<string, Record<string, unknown>>;
}

/** Just enough of a world: who's the active GM, its actors, and hooks. */
const world = vi.hoisted(() => ({
    activeGM: false,
    actors: [] as FakeActor[],
    hooks: new Map<string, () => void>(),
    updates: [] as { actor: string; update: Record<string, unknown> }[],
    /** Actors whose updates Foundry skips (a hook vetoes them). */
    vetoed: new Set<string>(),
    warnings: [] as string[],
}));

vi.mock("../../foundry/users", () => ({
    isActiveGM: () => world.activeGM,
    userByName: () => null,
}));
vi.mock("../../foundry/hooks", () => ({
    onHook: (name: string, fn: () => void) => {
        world.hooks.set(name, fn);
        return 1;
    },
}));
vi.mock("../../foundry/actors", () => ({
    worldActors: () => world.actors,
    isTokenActor: () => false,
    ownActorFlags: (actor: FakeActor, scope: string) => actor.flags[scope],
    actorFlags: (actor: FakeActor, scope: string) => actor.flags[scope],
}));
vi.mock("../../foundry/documents", () => ({
    replaceInUpdate: (
        update: Record<string, unknown>,
        path: string,
        value: unknown,
    ) => {
        update[path] = { replaced: value };
    },
    updateDocument: async (
        actor: FakeActor,
        update: Record<string, unknown>,
    ) => {
        if (world.vetoed.has(actor.uuid)) return false;
        world.updates.push({ actor: actor.uuid, update });
        // Applied as a replacement, as Foundry does with ForcedReplacement.
        for (const [path, value] of Object.entries(update)) {
            const [, scope, key] = path.split(".");
            actor.flags[scope!] = {
                ...actor.flags[scope!],
                [key!]: (value as { replaced: unknown }).replaced,
            };
        }
        return true;
    },
}));
vi.mock("../../foundry/journals", () => ({
    // The world is already migrated: only actors are left.
    journalById: () => ({ id: "journal" }),
    journalFlag: () => ({}),
    findJournal: () => null,
}));
vi.mock("../../foundry/settings", () => ({
    getSetting: (key: string) => (key === "worldJournalId" ? "journal" : []),
}));
vi.mock("../../foundry/i18n", () => ({
    localize: (key: string) => key,
    localizeText: (text: unknown) => String(text),
}));
vi.mock("../../foundry/utils", () => ({ randomId: () => "random" }));
vi.mock("../../foundry/macros", () => ({ macroByName: () => null }));
vi.mock("../../foundry/notifications", () => ({
    notifyInfo: () => undefined,
    notifyWarn: (message: string) => {
        world.warnings.push(message);
    },
}));
vi.mock("../../foundry/Logger", () => ({
    Logger: {
        warn: () => undefined,
        debug: () => undefined,
        error: () => undefined,
    },
}));
vi.mock("../../dnd5e/actors", () => ({ toolKeyOf: () => null }));
vi.mock("../../dnd5e/config", () => ({
    abilityLabel: (key: string) => key,
    skillLabel: (key: string) => key,
    toolLabel: (key: string) => key,
}));
vi.mock("../../runtime/relay", () => ({
    runExclusive: (job: () => Promise<unknown>) => job(),
}));

const { migrateV1Data, resumeMigrationWhenActiveGM, runMigration } =
    await import("../../runtime/migration");

const v1Actor = (uuid: string): FakeActor => ({
    uuid,
    name: uuid,
    flags: {
        "downtime-dnd5e": {
            trainingItems: [
                {
                    id: "v1item",
                    name: "Train Athletics",
                    img: "",
                    progressionStyle: "FIXED",
                    fixedIncrease: 1,
                    progress: 0,
                    completionAt: 10,
                    changes: [],
                },
            ],
        },
    },
});

const migrated = (actor: FakeActor) =>
    actor.flags["downtime-dnd5e"]!.store as { items: object } | undefined;

beforeEach(() => {
    world.activeGM = false;
    world.actors = [];
    world.hooks.clear();
    world.updates = [];
    world.vetoed.clear();
    world.warnings = [];
});

describe("V1 → V3 migration", () => {
    it("writes each actor's store as a whole replacement", async () => {
        world.activeGM = true;
        const actor = v1Actor("Actor.a");
        world.actors = [actor];
        await runMigration();
        expect(world.updates).toHaveLength(1);
        expect(world.updates[0]!.update).toEqual({
            "flags.downtime-dnd5e.store": {
                replaced: expect.objectContaining({ schemaVersion: 3 }),
            },
        });
        expect(Object.keys(migrated(actor)!.items)).toEqual(["v1item"]);
    });

    it("leaves out a record it can't convert, reporting it, and converts the rest", async () => {
        world.activeGM = true;
        const actor = v1Actor("Actor.a");
        const flags = actor.flags["downtime-dnd5e"]!;
        const items = flags.trainingItems as unknown[];
        const broken = Object.defineProperty({ id: "bad" }, "name", {
            enumerable: true,
            get() {
                throw new Error("boom");
            },
        });
        // A log entry that isn't an object: set aside, not a failure.
        const oddLog = { ...(items[0] as object), id: "odd", changes: [null] };
        flags.trainingItems = [broken, ...items, oddLog];

        const report = migrateV1Data(flags.trainingItems, [], null);
        expect(report.items.map((i) => i.id)).toEqual(["v1item", "odd"]);
        expect(report.issues).toContainEqual({
            itemId: "bad",
            issue: {
                severity: "fatal",
                path: "items[0]",
                message: {
                    key: "downtime-dnd5e.Data.V1RecordFailed",
                    vars: { error: "boom" },
                },
            },
        });

        // So the store is converted, not left as it was.
        world.actors = [actor];
        await runMigration();
        expect(Object.keys(migrated(actor)!.items)).toEqual(["v1item", "odd"]);
    });

    it("counts a store whose write Foundry skipped as failed, leaving it unmigrated", async () => {
        world.activeGM = true;
        const vetoed = v1Actor("Actor.vetoed");
        const other = v1Actor("Actor.other");
        world.actors = [vetoed, other];
        world.vetoed.add(vetoed.uuid);

        await runMigration();
        expect(migrated(vetoed)).toBeUndefined();
        expect(vetoed.flags["downtime-dnd5e"]!.trainingItems).toHaveLength(1);
        expect(Object.keys(migrated(other)!.items)).toEqual(["v1item"]);
        expect(world.warnings).toContain("downtime-dnd5e.V3.MigrationFailed");

        // Run again once it's allowed: it's migrated then.
        world.vetoed.clear();
        await runMigration();
        expect(Object.keys(migrated(vetoed)!.items)).toEqual(["v1item"]);
    });

    it("resumes when this client becomes the active GM", async () => {
        const actor = v1Actor("Actor.a");
        world.actors = [actor];
        resumeMigrationWhenActiveGM();
        const fire = async (hook: string) => {
            world.hooks.get(hook)!();
            // Let the migration's awaits run.
            await new Promise((resolve) => setTimeout(resolve, 0));
        };

        // Another user connecting while this client isn't the active GM: nothing.
        await fire("userConnected");
        expect(migrated(actor)).toBeUndefined();

        // The active GM left: this client takes over and migrates what's left.
        world.activeGM = true;
        await fire("userConnected");
        expect(migrated(actor)).toBeDefined();

        // Still the active GM: not run again.
        const later = v1Actor("Actor.b");
        world.actors = [actor, later];
        await fire("updateUser");
        expect(migrated(later)).toBeUndefined();
    });
});
