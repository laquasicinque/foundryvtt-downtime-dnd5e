import { describe, expect, it } from "vite-plus/test";
import {
    buildEntry,
    type EntrySource,
    type SavedCategory,
} from "../../../model/storage/compendium";
import { executeCommand } from "../../../model/commands/execute";
import { WORLD_STORE } from "../../../model/storage/stores";
import type { StoreRef, TrackedItemData } from "../../../types/data";
import { item, skillMethod } from "../../helpers/fixtures";
import { MemoryBackend } from "../../helpers/MemoryBackend";
import {
    gmUser,
    memoryEnv,
    otherPlayer,
    player,
} from "../../helpers/memoryEnv";

const aliceStore: StoreRef = { kind: "ACTOR", actorUuid: "Actor.alice" };
const PACK = "Compendium.world.downtimes.JournalEntry";

function setup(existing: TrackedItemData[] = []) {
    const backend = new MemoryBackend()
        .seed(aliceStore, existing)
        .seed(WORLD_STORE, []);
    const env = memoryEnv(backend, {
        "Actor.alice": { name: "Alice", owners: [player.id] },
    });
    const save = (
        data: TrackedItemData,
        { forPlayers = true, category = null as SavedCategory | null } = {},
    ) => {
        const entry = buildEntry(data, {
            category,
            descriptionTitle: "Description",
            sheetClass: "",
            escapeHTML: (text) => text,
        }) as Omit<EntrySource, "id">;
        const uuid = `${PACK}.${data.id}`;
        env.entries.set(uuid, { ...entry, id: data.id });
        if (forPlayers) env.forPlayers.add(uuid);
        return uuid;
    };
    const add = (
        uuids: string[],
        user = gmUser,
        store = aliceStore,
        commandId?: string,
    ) =>
        executeCommand(
            {
                type: "ADD_FROM_COMPENDIUM",
                store,
                uuids,
                ...(commandId && { commandId }),
            },
            user,
            env,
        );
    const items = () => backend.stores.get("actor:Actor.alice")!.items;
    const categories = () =>
        backend.stores.get("actor:Actor.alice")!.categories;
    return { backend, save, add, items, categories };
}

const saved = (overrides: Partial<TrackedItemData> = {}) =>
    item({ id: "saved1", methods: [skillMethod()], ...overrides });

describe("ADD_FROM_COMPENDIUM", () => {
    it("adds a copy with a new id, remembering where it came from", async () => {
        const { save, add, items } = setup();
        const uuid = save(saved());
        expect(await add([uuid])).toMatchObject({ ok: true, imported: 1 });
        const [added] = items();
        expect(added!.id).not.toBe("saved1");
        expect(added!.methods).toEqual([skillMethod()]);
        expect(added!.source).toEqual({ uuid, modifiedTime: 1_000 });
    });

    it("adds another copy each time, but once per command", async () => {
        const { save, add, items } = setup();
        const uuid = save(saved());
        await add([uuid]);
        await add([uuid]);
        expect(items()).toHaveLength(2);
        const id = "cmd0000007abcdef";
        await add([uuid], gmUser, aliceStore, id);
        expect(await add([uuid], gmUser, aliceStore, id)).toMatchObject({
            duplicate: true,
        });
        expect(items()).toHaveLength(3);
    });

    it("puts linked downtimes' references on the new copies", async () => {
        const { save, add, items } = setup();
        const second = save(saved({ id: "saved2", name: "Second" }));
        const first = save(
            saved({
                name: "First",
                milestones: [
                    {
                        id: "ms",
                        label: "",
                        at: 1,
                        match: "CROSS",
                        maxTimes: 1,
                        revertWithCause: true,
                        actions: [
                            {
                                id: "a",
                                kind: "ADJUST_PROGRESS",
                                ref: { kind: "ITEM", id: "saved2" },
                                delta: 1,
                            },
                        ],
                    },
                ],
            }),
        );
        await add([first, second]);
        const byName = (name: string) => items().find((i) => i.name === name)!;
        expect(byName("First").milestones[0]!.actions[0]).toMatchObject({
            ref: { kind: "ITEM", id: byName("Second").id },
        });
    });

    it("uses the category with the same name, or makes it", async () => {
        const { save, add, items, categories } = setup();
        const category = { name: "Crafting", description: "" };
        await add([
            save(saved(), { category }),
            save(saved({ id: "saved2" }), { category }),
        ]);
        await add([save(saved(), { category })]);
        expect(categories().map((c) => c.name)).toEqual(["Crafting"]);
        expect(items().map((i) => i.categoryId)).toEqual(
            Array(3).fill(categories()[0]!.id),
        );
    });

    it("adds nothing if any entry can't be read", async () => {
        const { save, add, items } = setup();
        expect(await add([save(saved()), `${PACK}.gone`])).toMatchObject({
            ok: false,
            error: { code: "INVALID" },
        });
        expect(items()).toHaveLength(0);
    });

    describe("from a player", () => {
        it("adds to an actor they own, never hidden", async () => {
            const { save, add, items } = setup();
            const uuid = save(saved({ hidden: true }));
            expect(await add([uuid], player)).toMatchObject({ ok: true });
            expect(items()[0]!.hidden).toBe(false);
            await add([uuid], gmUser);
            expect(items()[1]!.hidden).toBe(true);
        });

        it("refuses others' actors and the world", async () => {
            const { save, add, items } = setup();
            const uuid = save(saved());
            const forbidden = { ok: false, error: { code: "FORBIDDEN" } };
            expect(await add([uuid], otherPlayer)).toMatchObject(forbidden);
            expect(await add([uuid], player, WORLD_STORE)).toMatchObject(
                forbidden,
            );
            expect(items()).toHaveLength(0);
        });

        it("refuses if any entry is from a compendium not meant for them", async () => {
            const { save, add, items } = setup();
            const open = save(saved());
            const editable = save(saved({ id: "saved2" }), {
                forPlayers: false,
            });
            expect(await add([open, editable], player)).toMatchObject({
                ok: false,
                error: { code: "FORBIDDEN" },
            });
            expect(items()).toHaveLength(0);
            expect(await add([open, editable], gmUser)).toMatchObject({
                imported: 2,
            });
        });
    });
});
