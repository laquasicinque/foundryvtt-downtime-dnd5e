import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { deriveState } from "../../../model/rules/derive";
import { bob, item, milestone, skillMethod } from "../../helpers/fixtures";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";
import { gmUser, memoryEnv, player } from "../../helpers/memoryEnv";
import { MemoryBackend } from "../../helpers/MemoryBackend";
import { WORLD_STORE } from "../../../model/storage/stores";
import {
    executeCommand,
    prepareCommand,
    recordFailedActions,
} from "../../../model/commands/execute";
import type {
    ActionCause,
    MilestoneAction,
    MilestoneEventData,
    StoreRef,
    TrackedItemData,
    TrackedItemTemplate,
} from "../../../types/data";
import type {
    ClientRoll,
    Command,
    CommandResult,
    UseMethodCommand,
} from "../../../types/commands";

const ALICE = "Actor.alice";
const BOB = "Actor.bob";
const aliceStore: StoreRef = { kind: "ACTOR", actorUuid: ALICE };
const bobStore: StoreRef = { kind: "ACTOR", actorUuid: BOB };

const actors = {
    [ALICE]: { name: "Alice", owners: ["user-a"] },
    [BOB]: { name: "Bob", owners: ["user-b"] },
};

const roll: ClientRoll = {
    formula: "1d20 + 5",
    total: 12,
    natural: 10,
    activityDc: null,
    rolled: { kind: "SKILL", key: "ath", label: "Athletics" },
    rollMode: "publicroll",
    messageId: null,
};

function setup(
    items: TrackedItemData[],
    extraStores: [StoreRef, TrackedItemData[]][] = [],
) {
    const backend = new MemoryBackend().seed(aliceStore, items);
    if (!extraStores.some(([ref]) => ref.kind === "WORLD"))
        backend.seed(WORLD_STORE, []);
    for (const [ref, storeItems] of extraStores) backend.seed(ref, storeItems);
    const env = memoryEnv(backend, actors);
    const exec = (command: Command, user = player) =>
        executeCommand(command, user, env);
    const get = (id = "item1", ref = aliceStore) => backend.item(ref, id)!;
    return { backend, env, exec, get };
}

const use = (overrides: Partial<UseMethodCommand> = {}): Command => ({
    type: "USE_METHOD",
    store: aliceStore,
    itemId: "item1",
    methodId: "m1",
    actorUuid: ALICE,
    roll,
    ...overrides,
});

const revert = (store: StoreRef = aliceStore, itemId = "item1"): Command => ({
    type: "REVERT_LATEST",
    store,
    itemId,
});

function expectError(result: CommandResult, code: string) {
    expect(result.ok ? "ok" : result.error.code).toBe(code);
}

/** An item whose first method use fires `actions`, approved automatically. */
const firesAt1 = (...actions: MilestoneAction[]) =>
    item({
        methods: [skillMethod()],
        approval: "AUTO",
        milestones: [milestone({ at: 1, actions })],
    });

const firing = (it: TrackedItemData) =>
    it.history.find((e): e is MilestoneEventData => e.kind === "MILESTONE")!;

const statusById = (it: TrackedItemData) =>
    Object.fromEntries(firing(it).actions.map((a) => [a.actionId, a.status]));

const {
    id: _id,
    history: _history,
    quarantine: _quarantine,
    schemaVersion: _schema,
    ...template
} = item({ name: "Next step" });
const nextStep: TrackedItemTemplate = template;

const grantTo = (
    id: string,
    recipient: Extract<MilestoneAction, { kind: "GRANT_ITEM" }>["recipient"],
): MilestoneAction => ({
    id,
    kind: "GRANT_ITEM",
    sourceUuid: "Item.sword",
    quantity: 1,
    recipient,
});

describe("actions of an actor's own items, triggered by a player", () => {
    const actions: MilestoneAction[] = [
        grantTo("own", { type: "TRIGGERING_ACTOR" }),
        grantTo("bob", { type: "ACTOR", actorUuids: [BOB], selection: "AUTO" }),
        {
            id: "macro",
            kind: "MACRO",
            macroUuid: "Macro.a",
            undoMacroUuid: null,
        },
        {
            id: "world",
            kind: "ADD_TRACKED_ITEM",
            template: nextStep,
            store: "WORLD",
            recipient: null,
        },
        {
            id: "same",
            kind: "ADD_TRACKED_ITEM",
            template: nextStep,
            store: "SAME",
            recipient: null,
        },
        {
            id: "adjust",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 1,
        },
    ];

    it("wait for a GM when they reach beyond the player's actors, whatever the item's approval says", async () => {
        const { env, exec, get } = setup(
            [firesAt1(...actions)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        expect((await exec(use())).ok).toBe(true);
        expect(statusById(get())).toEqual({
            own: "APPLIED",
            bob: "PENDING_APPROVAL",
            macro: "PENDING_APPROVAL",
            world: "PENDING_APPROVAL",
            same: "APPLIED",
            adjust: "PENDING_APPROVAL",
        });
        expect(env.calls).toEqual([
            { kind: "grantItem", args: ["Item.sword", 1, ALICE] },
        ]);
        expect(deriveState(get("rep", WORLD_STORE)).value).toBe(0);
    });

    it("wait for a GM when a contributor rewarded is someone else's actor", async () => {
        const history = new HistoryBuilder().method("e0", 0, {
            contributor: bob,
        }).events;
        const contributors = firesAt1({
            id: "all",
            kind: "GRANT_ITEM",
            sourceUuid: "Item.sword",
            quantity: 1,
            recipient: {
                type: "CONTRIBUTORS",
                filter: {
                    window: "ALL_TIME",
                    minNet: null,
                    minAttempts: null,
                    methodIds: [],
                },
                selection: "AUTO",
            },
        });
        const { env, exec, get } = setup([{ ...contributors, history }]);
        await exec(use());
        expect(statusById(get())).toEqual({ all: "PENDING_APPROVAL" });
        expect(env.calls).toEqual([]);
    });

    it("run once a GM approves them", async () => {
        const { env, exec, get } = setup([firesAt1(actions[1]!)]);
        await exec(use());
        const approved = await exec(
            {
                type: "RESOLVE_APPROVAL",
                store: aliceStore,
                itemId: "item1",
                milestoneEventId: firing(get()).id,
                actionId: "bob",
                approved: true,
            },
            gmUser,
        );
        expect(approved.ok).toBe(true);
        expect(env.calls).toEqual([
            { kind: "grantItem", args: ["Item.sword", 1, BOB] },
        ]);
    });

    it("run at once when a GM triggers them", async () => {
        const { exec, get } = setup(
            [firesAt1(...actions)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        await exec(use(), gmUser);
        expect(new Set(Object.values(statusById(get())))).toEqual(
            new Set(["APPLIED"]),
        );
    });

    it("don't change for world items (the GM's own config)", async () => {
        const backend = new MemoryBackend()
            .seed(WORLD_STORE, [firesAt1(actions[1]!)])
            .seed(aliceStore, []);
        const env = memoryEnv(backend, actors);
        await executeCommand(use({ store: WORLD_STORE }), player, env);
        expect(statusById(backend.item(WORLD_STORE, "item1")!)).toEqual({
            bob: "APPLIED",
        });
    });
});

describe("what a revert deletes", () => {
    const reward = grantTo("reward", { type: "TRIGGERING_ACTOR" });

    function recording(env: ReturnType<typeof memoryEnv>) {
        const causes: (ActionCause | undefined)[] = [];
        const deleted: { uuids: string[]; createdFor?: ActionCause }[] = [];
        env.effects.grantItem = async (
            _source,
            _quantity,
            actor,
            id,
            cause,
        ) => {
            causes.push(cause);
            const uuid = `${actor}.Item.${id ?? "granted"}`;
            if (cause) env.made.set(uuid, cause);
            return [uuid];
        };
        env.effects.deleteDocuments = async (uuids, createdFor) =>
            void deleted.push({ uuids, createdFor });
        return { causes, deleted };
    }

    it("marks granted documents with the action, and deletes only what that action made", async () => {
        const { env, exec, get } = setup([firesAt1(reward)]);
        const { causes, deleted } = recording(env);
        await exec(use());
        const cause: ActionCause = {
            store: aliceStore,
            itemId: "item1",
            milestoneEventId: firing(get()).id,
            actionId: "reward",
        };
        expect(causes).toEqual([cause]);
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(deleted).toEqual([
            {
                uuids: firing(get()).actions[0]!.createdUuids,
                createdFor: cause,
            },
        ]);
    });

    it("names the milestone, not the approval, on what's granted once approved", async () => {
        const { env, exec, get } = setup([
            { ...firesAt1(reward), approval: "GM" },
        ]);
        const { causes } = recording(env);
        await exec(use());
        const milestoneEventId = firing(get()).id;
        await exec(
            {
                type: "RESOLVE_APPROVAL",
                store: aliceStore,
                itemId: "item1",
                milestoneEventId,
                actionId: "reward",
                approved: true,
            },
            gmUser,
        );
        expect(causes).toEqual([
            {
                store: aliceStore,
                itemId: "item1",
                milestoneEventId,
                actionId: "reward",
            },
        ]);
    });

    it("still deletes them after the item moved to another actor", async () => {
        const { env, exec, get } = setup([firesAt1(reward)], [[bobStore, []]]);
        const { causes, deleted } = recording(env);
        await exec(use(), gmUser);
        const from = causes[0]!;
        const uuids = firing(get()).actions[0]!.createdUuids;

        const moved = await exec(
            {
                type: "TRANSFER",
                store: aliceStore,
                dest: bobStore,
                mode: "MOVE",
                itemIds: ["item1"],
                choices: {},
            },
            gmUser,
        );
        expect(moved.ok).toBe(true);
        const destId = (moved.ok && moved.transferred?.item1) || "";
        const to: ActionCause = { ...from, store: bobStore, itemId: destId };
        expect(env.calls.filter((c) => c.kind === "remarkDocuments")).toEqual([
            { kind: "remarkDocuments", args: [uuids, from, to] },
        ]);

        expect((await exec(revert(bobStore, destId), gmUser)).ok).toBe(true);
        expect(deleted).toEqual([{ uuids, createdFor: to }]);
    });
});

describe("what a revert undoes in other stores", () => {
    const addToWorld: MilestoneAction = {
        id: "add",
        kind: "ADD_TRACKED_ITEM",
        template: nextStep,
        store: "WORLD",
        recipient: null,
    };

    it("removes a tracked item its action added", async () => {
        const { backend, exec, get } = setup([firesAt1(addToWorld)]);
        await exec(use(), gmUser);
        const [added] = firing(get()).actions[0]!.createdItems;
        expect(backend.item(WORLD_STORE, added!.itemId)?.createdBy).toEqual({
            store: aliceStore,
            itemId: "item1",
            milestoneEventId: firing(get()).id,
            actionId: "add",
        });
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(backend.item(WORLD_STORE, added!.itemId)).toBeUndefined();
    });

    it("keeps one an actor's history only names, and says so", async () => {
        const history = new HistoryBuilder()
            .adjust("e1", 1)
            .milestone("e2", "ms1", "e1", [
                {
                    actionId: "add",
                    kind: "ADD_TRACKED_ITEM",
                    createdItems: [{ store: WORLD_STORE, itemId: "victim" }],
                },
            ]).events;
        const { backend, exec } = setup(
            [{ ...firesAt1(addToWorld), history }],
            [[WORLD_STORE, [item({ id: "victim", name: "Victim" })]]],
        );
        const result = await exec(revert(), gmUser);
        expect(result.ok && result.warnings).toMatchObject([
            { key: "downtime-dnd5e.Revert.KeptItem", vars: { item: "Victim" } },
        ]);
        expect(backend.item(WORLD_STORE, "victim")).toBeDefined();
    });

    it("reverts an adjustment only if it names the action", async () => {
        const adjustRep: MilestoneAction = {
            id: "adj",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 2,
        };
        // Made by the action: reverted with it.
        const made = setup(
            [firesAt1(adjustRep)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        await made.exec(use(), gmUser);
        expect(deriveState(made.get("rep", WORLD_STORE)).value).toBe(2);
        expect((await made.exec(revert(), gmUser)).ok).toBe(true);
        expect(deriveState(made.get("rep", WORLD_STORE)).value).toBe(0);

        // Only named by an actor's history: left alone.
        const others = new HistoryBuilder().adjust("w1", 3).events;
        const history = new HistoryBuilder()
            .adjust("e1", 1)
            .milestone("e2", "ms1", "e1", [
                {
                    actionId: "adj",
                    kind: "ADJUST_PROGRESS",
                    adjustedEvent: {
                        store: WORLD_STORE,
                        itemId: "rep",
                        eventId: "w1",
                    },
                },
            ]).events;
        const named = setup(
            [{ ...firesAt1(adjustRep), history }],
            [
                [
                    WORLD_STORE,
                    [item({ id: "rep", name: "Rep", history: others })],
                ],
            ],
        );
        const result = await named.exec(revert(), gmUser);
        expect(result.ok && result.warnings).toMatchObject([
            { key: "downtime-dnd5e.Revert.KeptAdjustment" },
        ]);
        expect(deriveState(named.get("rep", WORLD_STORE)).value).toBe(3);
        expect(deriveState(named.get()).value).toBe(0);
    });
});

describe("a milestone action that fails part-way", () => {
    it("deletes what it already granted to earlier recipients", async () => {
        const { env, exec, get } = setup([
            firesAt1(
                grantTo("both", {
                    type: "ACTOR",
                    actorUuids: [ALICE, BOB],
                    selection: "AUTO",
                }),
            ),
        ]);
        env.effects.grantItem = async (_source, _quantity, actor) => {
            if (actor === BOB) throw new Error("no room");
            return [`${actor}.Item.granted`];
        };
        await exec(use(), gmUser);
        expect(firing(get()).actions[0]).toMatchObject({
            status: "FAILED",
            createdUuids: [],
        });
        expect(env.calls).toEqual([
            { kind: "deleteDocuments", args: [[`${ALICE}.Item.granted`]] },
        ]);
    });

    it("takes back the tracked items it added to earlier stores", async () => {
        const { backend, exec, get } = setup(
            [
                firesAt1({
                    id: "add",
                    kind: "ADD_TRACKED_ITEM",
                    template: nextStep,
                    store: "RECIPIENT_ACTOR",
                    recipient: {
                        type: "ACTOR",
                        actorUuids: [ALICE, BOB],
                        selection: "AUTO",
                    },
                }),
            ],
            [[bobStore, []]],
        );
        backend.stores.get(`actor:${BOB}`)!.readOnly = {
            key: "downtime-dnd5e.Error.LockedCompendium",
        };
        await exec(use(), gmUser);
        expect(firing(get()).actions[0]).toMatchObject({
            status: "FAILED",
            createdItems: [],
        });
        expect(backend.stores.get(`actor:${ALICE}`)!.items).toHaveLength(1);
    });
});

describe("reverting while follow-ups run", () => {
    it("waits until the milestone's macros have run", async () => {
        const { env, exec } = setup([
            firesAt1({
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: "Macro.undo",
            }),
        ]);
        env.followUpsRunning = new Map();
        const prepared = await prepareCommand(use(), gmUser, env);
        const early = await exec(revert(), gmUser);
        expectError(early, "BLOCKED");
        expect(!early.ok && early.error.message).toEqual({
            key: "downtime-dnd5e.Error.FollowUpsRunning",
        });

        await prepared.followUp();
        expect(env.followUpsRunning.size).toBe(0);
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(env.calls.map((c) => c.args)).toEqual([
            ["Macro.a", false],
            ["Macro.undo", true],
        ]);
    });

    const undoable = () =>
        setup(
            [
                firesAt1({
                    id: "macro",
                    kind: "MACRO",
                    macroUuid: "Macro.a",
                    undoMacroUuid: "Macro.undo",
                }),
            ],
            [[bobStore, []]],
        );

    it("waits until a failed macro is recorded as failed", async () => {
        const { env, exec, get } = undoable();
        env.followUpsRunning = new Map();
        env.effects.runMacro = async (uuid, ctx) => {
            env.calls.push({ kind: "runMacro", args: [uuid, ctx.undo] });
            if (!ctx.undo) throw new Error("macro broke");
        };
        const prepared = await prepareCommand(use(), gmUser, env);
        // The GM records it through the command queue: a revert queued
        // before it runs first.
        let queued: CommandResult | null = null;
        const failures = await prepared.followUp(async (failed) => {
            queued = await exec(revert(), gmUser);
            await recordFailedActions(failed, env);
        });
        expect(failures).toHaveLength(1);
        expectError(queued!, "BLOCKED");
        expect(firing(get()).actions[0]!.status).toBe("FAILED");

        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(env.calls.map((c) => c.args)).toEqual([["Macro.a", false]]);
    });

    it("refuses to move the item meanwhile", async () => {
        const { env, exec, get } = undoable();
        env.followUpsRunning = new Map();
        const move: Command = {
            type: "TRANSFER",
            store: aliceStore,
            dest: bobStore,
            mode: "MOVE",
            itemIds: ["item1"],
            choices: {},
        };
        const prepared = await prepareCommand(use(), gmUser, env);
        const early = await exec(move, gmUser);
        expectError(early, "BLOCKED");
        expect(!early.ok && early.error.message).toMatchObject({
            key: "downtime-dnd5e.Error.MoveFollowUpsRunning",
        });
        expect(get()).toBeDefined();

        await prepared.followUp();
        expect((await exec(move, gmUser)).ok).toBe(true);
        expect(get("item1", bobStore)).toBeDefined();
    });

    describe("a macro that never finishes", () => {
        afterEach(() => {
            vi.useRealTimers();
            vi.restoreAllMocks();
        });

        it("holds reverts back for a few minutes at most", async () => {
            vi.useFakeTimers();
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const { env, exec } = undoable();
            env.followUpsRunning = new Map();
            env.effects.runMacro = async (uuid, ctx) => {
                env.calls.push({ kind: "runMacro", args: [uuid, ctx.undo] });
                if (!ctx.undo) await new Promise(() => {});
            };
            const prepared = await prepareCommand(use(), gmUser, env);
            void prepared.followUp();
            expectError(await exec(revert(), gmUser), "BLOCKED");

            vi.advanceTimersByTime(5 * 60_000);
            expect(env.followUpsRunning.size).toBe(0);
            expect(warn).toHaveBeenCalledTimes(1);
            expect((await exec(revert(), gmUser)).ok).toBe(true);
        });
    });
});

describe("MOVE_METHOD delivered twice", () => {
    it("copies the method once", async () => {
        const { exec, get } = setup([item({ methods: [skillMethod()] })]);
        const copy: Command = {
            type: "MOVE_METHOD",
            store: aliceStore,
            itemId: "item1",
            methodId: "m1",
            dest: aliceStore,
            destItemId: "item1",
            index: 1,
            copy: true,
            commandId: "cmd0000011abcdef",
        };
        expect((await exec(copy, gmUser)).ok).toBe(true);
        expect(await exec(copy, gmUser)).toMatchObject({
            ok: true,
            duplicate: true,
        });
        expect(get().methods).toHaveLength(2);
    });
});

describe("a commit that fails part-way", () => {
    const actions: MilestoneAction[] = [
        grantTo("reward", { type: "TRIGGERING_ACTOR" }),
        {
            id: "macro",
            kind: "MACRO",
            macroUuid: "Macro.a",
            undoMacroUuid: null,
        },
        {
            id: "adj",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 1,
        },
    ];

    function failingStore(backend: MemoryBackend, failing: StoreRef["kind"]) {
        const commit = backend.commit.bind(backend);
        backend.commit = async (store, data) => {
            if (store.kind === failing) throw new Error("disk full");
            return commit(store, data);
        };
    }

    it("still runs the follow-ups of what was saved, and keeps its documents", async () => {
        const { backend, env, exec, get } = setup(
            [firesAt1(...actions)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        failingStore(backend, "WORLD");
        expectError(await exec(use(), gmUser), "FAILED");
        // The actor's store (with the milestone) was saved; the world's wasn't.
        expect(firing(get())).toBeDefined();
        expect(env.calls.map((c) => c.kind)).toEqual(["grantItem", "runMacro"]);
    });

    it("runs none of them, and takes the documents back, when that wasn't saved", async () => {
        const { backend, env, exec, get } = setup(
            [firesAt1(...actions)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        failingStore(backend, "ACTOR");
        expectError(await exec(use(), gmUser), "FAILED");
        expect(get().history).toEqual([]);
        expect(env.calls.map((c) => c.kind)).toEqual([
            "grantItem",
            "deleteDocuments",
        ]);
    });
});

describe("moving an item out of an actor's store", () => {
    const reward = grantTo("reward", { type: "TRIGGERING_ACTOR" });
    const moveTo = (dest: StoreRef): Command => ({
        type: "TRANSFER",
        store: aliceStore,
        dest,
        mode: "MOVE",
        itemIds: ["item1"],
        choices: {},
    });
    const stored = (backend: MemoryBackend, itemId = "item1") =>
        backend.stores
            .get(`actor:${ALICE}`)!
            .items.find((i) => i.id === itemId)!;

    it("takes along only what its actions verifiably made: the world doesn't undo what its owners named", async () => {
        const { backend, env, exec, get } = setup(
            [firesAt1(reward)],
            [[bobStore, [item({ id: "victim", name: "Victim" })]]],
        );
        await exec(use(), gmUser);
        await exec(
            { type: "ADJUST", store: bobStore, itemId: "victim", delta: 3 },
            gmUser,
        );
        const bobEvent = get("victim", bobStore).history.at(-1)!.id;
        // Alice's owners write her flags: her item's history names Bob's things.
        const result = firing(stored(backend)).actions[0]!;
        const granted = [...result.createdUuids];
        result.createdUuids.push(
            "Actor.bob",
            "Scene.important",
            `${BOB}.Item.x`,
        );
        result.createdItems.push({ store: bobStore, itemId: "victim" });
        result.adjustedEvent = {
            store: bobStore,
            itemId: "victim",
            eventId: bobEvent,
        };

        expect((await exec(moveTo(WORLD_STORE), gmUser)).ok).toBe(true);
        expect(firing(get("item1", WORLD_STORE)).actions[0]).toMatchObject({
            createdUuids: granted,
            createdItems: [],
            adjustedEvent: null,
        });
        expect(
            env.calls
                .filter((c) => c.kind === "remarkDocuments")
                .map((c) => c.args[0]),
        ).toEqual([granted]);

        env.calls.length = 0;
        expect((await exec(revert(WORLD_STORE), gmUser)).ok).toBe(true);
        expect(env.calls).toEqual([
            { kind: "deleteDocuments", args: [granted] },
        ]);
        expect(deriveState(get("victim", bobStore)).value).toBe(3);
    });

    it("the same into another actor's store", async () => {
        const { backend, exec, get } = setup(
            [firesAt1(reward)],
            [[bobStore, []]],
        );
        await exec(use(), gmUser);
        firing(stored(backend)).actions[0]!.createdUuids.push(
            `${BOB}.Item.older`,
        );
        const moved = await exec(moveTo(bobStore), gmUser);
        const destId = (moved.ok && moved.transferred?.item1) || "";
        expect(firing(get(destId, bobStore)).actions[0]!.createdUuids).toEqual([
            `${ALICE}.Item.granted1`,
        ]);
    });

    it("keeps the tracked items and adjustments its actions made, so a revert there still undoes them", async () => {
        const actions: MilestoneAction[] = [
            {
                id: "add",
                kind: "ADD_TRACKED_ITEM",
                template: nextStep,
                store: "WORLD",
                recipient: null,
            },
            {
                id: "adj",
                kind: "ADJUST_PROGRESS",
                ref: { kind: "ITEM", id: "rep" },
                delta: 2,
            },
        ];
        const { exec, get } = setup(
            [firesAt1(...actions)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        await exec(use(), gmUser);
        const [added] = firing(get()).actions[0]!.createdItems;

        expect((await exec(moveTo(WORLD_STORE), gmUser)).ok).toBe(true);
        const kept = firing(get("item1", WORLD_STORE)).actions;
        expect(kept[0]!.createdItems).toEqual([added]);
        expect(kept[1]!.adjustedEvent).toMatchObject({ itemId: "rep" });

        expect((await exec(revert(WORLD_STORE), gmUser)).ok).toBe(true);
        expect(get(added!.itemId, WORLD_STORE)).toBeUndefined();
        expect(deriveState(get("rep", WORLD_STORE)).value).toBe(0);
    });

    it("keeps a held adjustment pointed at its target when that moves too", async () => {
        const adjust: MilestoneAction = {
            id: "adj",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 1,
        };
        const { exec, get } = setup([
            { ...firesAt1(adjust), approval: "GM" },
            item({ id: "rep" }),
        ]);
        await exec(use());
        expect(statusById(get())).toEqual({ adj: "PENDING_APPROVAL" });
        const moved = await exec(
            {
                type: "TRANSFER",
                store: aliceStore,
                dest: WORLD_STORE,
                mode: "MOVE",
                itemIds: ["item1", "rep"],
                choices: {},
            },
            gmUser,
        );
        expect(moved.ok).toBe(true);
        const held = firing(get("item1", WORLD_STORE)).actions[0]!.held;
        expect(held?.target).toEqual({ store: WORLD_STORE, itemId: "rep" });

        const approved = await exec(
            {
                type: "RESOLVE_APPROVAL",
                store: WORLD_STORE,
                itemId: "item1",
                milestoneEventId: firing(get("item1", WORLD_STORE)).id,
                actionId: "adj",
                approved: true,
            },
            gmUser,
        );
        expect(approved.ok).toBe(true);
        expect(get("item1", WORLD_STORE).history.at(-1)).toMatchObject({
            kind: "APPROVAL",
            result: { status: "APPLIED" },
        });
        expect(deriveState(get("rep", WORLD_STORE)).value).toBe(1);
    });

    describe("a held adjustment's target moved where the move couldn't follow the hold", () => {
        const CAROL = "Actor.carol";
        const carolStore: StoreRef = { kind: "ACTOR", actorUuid: CAROL };
        const adjust: MilestoneAction = {
            id: "adj",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 1,
        };
        const moveRep = (dest: StoreRef): Command => ({
            type: "TRANSFER",
            store: WORLD_STORE,
            dest,
            mode: "MOVE",
            itemIds: ["rep"],
            choices: {},
        });
        const approve = (get: (id?: string) => TrackedItemData): Command => ({
            type: "RESOLVE_APPROVAL",
            store: aliceStore,
            itemId: "item1",
            milestoneEventId: firing(get()).id,
            actionId: "adj",
            approved: true,
        });

        it("adjusts it where it is now", async () => {
            const { exec, get } = setup(
                [firesAt1(adjust)],
                [
                    [WORLD_STORE, [item({ id: "rep" })]],
                    [bobStore, []],
                ],
            );
            await exec(use());
            expect(statusById(get())).toEqual({ adj: "PENDING_APPROVAL" });
            expect((await exec(moveRep(bobStore), gmUser)).ok).toBe(true);
            // Alice's store wasn't loaded by the move: the hold still names the world.
            expect(firing(get()).actions[0]!.held?.target).toEqual({
                store: WORLD_STORE,
                itemId: "rep",
            });

            expect((await exec(approve(get), gmUser)).ok).toBe(true);
            expect(get().history.at(-1)).toMatchObject({
                kind: "APPROVAL",
                result: {
                    status: "APPLIED",
                    adjustedEvent: { store: bobStore, itemId: "rep" },
                },
            });
            expect(deriveState(get("rep", bobStore)).value).toBe(1);
        });

        it("fails if several stores have an item with its id", async () => {
            const { exec, get } = setup(
                [firesAt1(adjust)],
                [
                    [WORLD_STORE, [item({ id: "rep" })]],
                    [bobStore, []],
                    [carolStore, [item({ id: "rep", name: "Not it" })]],
                ],
            );
            await exec(use());
            expect((await exec(moveRep(bobStore), gmUser)).ok).toBe(true);

            expect((await exec(approve(get), gmUser)).ok).toBe(true);
            expect(get().history.at(-1)).toMatchObject({
                kind: "APPROVAL",
                result: {
                    status: "FAILED",
                    message: {
                        key: "downtime-dnd5e.Error.AdjustTargetNotFound",
                    },
                },
            });
            expect(deriveState(get("rep", bobStore)).value).toBe(0);
            expect(deriveState(get("rep", carolStore)).value).toBe(0);
        });

        it("holds what an item found by its id would do, as it may be one a player wrote", async () => {
            const planted = item({
                id: "rep",
                progress: { target: 1, min: 0, max: 1 },
                milestones: [
                    milestone({
                        id: "grant",
                        at: 1,
                        actions: [
                            {
                                id: "g",
                                kind: "GRANT_ITEM",
                                sourceUuid: "Item.sword",
                                quantity: 1,
                                recipient: { type: "OWNING_ACTOR" },
                            },
                        ],
                    }),
                ],
            });
            const { exec, get } = setup(
                [firesAt1(adjust)],
                [
                    [WORLD_STORE, [item({ id: "rep" })]],
                    [bobStore, [planted]],
                ],
            );
            await exec(use());
            // The world's "rep" goes; Bob's store has one with the same id.
            expect(
                (
                    await exec(
                        {
                            type: "DELETE_ITEM",
                            store: WORLD_STORE,
                            itemId: "rep",
                        },
                        gmUser,
                    )
                ).ok,
            ).toBe(true);

            expect((await exec(approve(get), gmUser)).ok).toBe(true);
            expect(get().history.at(-1)).toMatchObject({
                kind: "APPROVAL",
                result: {
                    status: "APPLIED",
                    adjustedEvent: { store: bobStore, itemId: "rep" },
                },
            });
            expect(statusById(get("rep", bobStore))).toEqual({
                g: "PENDING_APPROVAL",
            });
        });
    });
});

describe("moving an item whose actions reached a third actor's store", () => {
    const actions: MilestoneAction[] = [
        {
            id: "add",
            kind: "ADD_TRACKED_ITEM",
            template: nextStep,
            store: "RECIPIENT_ACTOR",
            recipient: { type: "TRIGGERING_ACTOR" },
        },
        // Found in the acting actor's store (Bob's).
        {
            id: "adj",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 2,
        },
    ];

    it("points what they made there at where it went, so a revert there still undoes it", async () => {
        const { exec, get } = setup(
            [],
            [
                [WORLD_STORE, [firesAt1(...actions)]],
                [bobStore, [item({ id: "rep" })]],
            ],
        );
        await exec(use({ store: WORLD_STORE, actorUuid: BOB }), gmUser);
        const [added] = firing(get("item1", WORLD_STORE)).actions[0]!
            .createdItems;
        expect(added?.store).toEqual(bobStore);
        expect(deriveState(get("rep", bobStore)).value).toBe(2);

        const moved = await exec(
            {
                type: "TRANSFER",
                store: WORLD_STORE,
                dest: aliceStore,
                mode: "MOVE",
                itemIds: ["item1"],
                choices: {},
            },
            gmUser,
        );
        expect(moved.ok).toBe(true);
        const milestoneEventId = firing(get()).id;
        const cause = (actionId: string): ActionCause => ({
            store: aliceStore,
            itemId: "item1",
            milestoneEventId,
            actionId,
        });
        expect(get(added!.itemId, bobStore).createdBy).toEqual(cause("add"));
        expect(get("rep", bobStore).history.at(-1)).toMatchObject({
            kind: "ADJUST",
            cause: cause("adj"),
        });

        const reverted = await exec(revert(), gmUser);
        expect(reverted.ok && (reverted.warnings ?? [])).toEqual([]);
        expect(get(added!.itemId, bobStore)).toBeUndefined();
        expect(deriveState(get("rep", bobStore)).value).toBe(0);
    });
});

describe("what a world item's revert undoes elsewhere", () => {
    it("leaves alone what names another action as its cause, and undoes older data naming none", async () => {
        const history = new HistoryBuilder()
            .adjust("e1", 1)
            .milestone("e2", "ms1", "e1", [
                {
                    actionId: "add",
                    kind: "ADD_TRACKED_ITEM",
                    createdItems: [
                        { store: bobStore, itemId: "theirs" },
                        { store: bobStore, itemId: "older" },
                    ],
                },
            ]).events;
        const otherAction: ActionCause = {
            store: bobStore,
            itemId: "x",
            milestoneEventId: "m",
            actionId: "a",
        };
        const { exec, get } = setup(
            [],
            [
                [WORLD_STORE, [{ ...firesAt1(), history }]],
                [
                    bobStore,
                    [
                        item({
                            id: "theirs",
                            name: "Theirs",
                            createdBy: otherAction,
                        }),
                        item({ id: "older" }),
                    ],
                ],
            ],
        );
        const result = await exec(revert(WORLD_STORE), gmUser);
        expect(result.ok && result.warnings).toMatchObject([
            { key: "downtime-dnd5e.Revert.KeptItem", vars: { item: "Theirs" } },
        ]);
        expect(get("theirs", bobStore)).toBeDefined();
        expect(get("older", bobStore)).toBeUndefined();
    });
});

describe("approving a held action", () => {
    const reward = grantTo("reward", { type: "TRIGGERING_ACTOR" });
    const approve = (
        milestoneEventId: string,
        actionId: string,
        extra: Partial<Extract<Command, { type: "RESOLVE_APPROVAL" }>> = {},
    ): Command => ({
        type: "RESOLVE_APPROVAL",
        store: aliceStore,
        itemId: "item1",
        milestoneEventId,
        actionId,
        approved: true,
        ...extra,
    });
    /** Alice's item as stored in her flags, which her owners can write. */
    const config = (backend: MemoryBackend) =>
        backend.stores
            .get(`actor:${ALICE}`)!
            .items.find((i) => i.id === "item1")!;

    it("records what it will do as it fires", async () => {
        const { exec, get } = setup([{ ...firesAt1(reward), approval: "GM" }]);
        await exec(use());
        expect(firing(get()).actions[0]).toMatchObject({
            status: "PENDING_APPROVAL",
            held: {
                action: reward,
                triggeringActorUuid: ALICE,
                recipientUuids: [ALICE],
            },
        });
    });

    it("runs that, not what the item's owners changed it to since", async () => {
        const { backend, env, exec, get } = setup([
            { ...firesAt1(reward), approval: "GM" },
        ]);
        await exec(use());
        config(backend).milestones[0]!.actions[0] = {
            ...grantTo("reward", {
                type: "ACTOR",
                actorUuids: [BOB],
                selection: "AUTO",
            }),
            sourceUuid: "Item.artifact",
        } as MilestoneAction;
        expect(
            (await exec(approve(firing(get()).id, "reward"), gmUser)).ok,
        ).toBe(true);
        expect(env.calls).toEqual([
            { kind: "grantItem", args: ["Item.sword", 1, ALICE] },
        ]);
    });

    const heldBefore = () =>
        new HistoryBuilder().method("e1", 1).milestone("e2", "ms1", "e1", [
            {
                actionId: "reward",
                kind: "GRANT_ITEM",
                status: "PENDING_APPROVAL",
            },
        ]).events;

    it("on an actor's item, only rejects one held before that was recorded", async () => {
        const { env, exec } = setup([
            { ...firesAt1(reward), history: heldBefore() },
        ]);
        const approved = await exec(approve("e2", "reward"), gmUser);
        expectError(approved, "BLOCKED");
        expect(!approved.ok && approved.error.message).toEqual({
            key: "downtime-dnd5e.Error.ApprovalNotRecorded",
        });
        expect(env.calls).toEqual([]);
        expect(
            (await exec(approve("e2", "reward", { approved: false }), gmUser))
                .ok,
        ).toBe(true);
    });

    it("on a world item, runs one held before that was recorded as configured", async () => {
        const { env, exec } = setup(
            [],
            [[WORLD_STORE, [{ ...firesAt1(reward), history: heldBefore() }]]],
        );
        expect(
            (
                await exec(
                    approve("e2", "reward", { store: WORLD_STORE }),
                    gmUser,
                )
            ).ok,
        ).toBe(true);
        expect(env.calls).toEqual([
            { kind: "grantItem", args: ["Item.sword", 1, ALICE] },
        ]);
    });

    it("lets the GM pick only among the actors listed when it fired", async () => {
        const picks = grantTo("reward", {
            type: "ACTOR",
            actorUuids: [ALICE],
            selection: "GM_PICKS",
        });
        const { backend, env, exec, get } = setup([firesAt1(picks)]);
        await exec(use());
        config(backend).milestones[0]!.actions[0] = grantTo("reward", {
            type: "ACTOR",
            actorUuids: [ALICE, BOB],
            selection: "GM_PICKS",
        });
        const id = firing(get()).id;
        expectError(
            await exec(
                approve(id, "reward", { recipientUuids: [BOB] }),
                gmUser,
            ),
            "INVALID",
        );
        expect(
            (
                await exec(
                    approve(id, "reward", { recipientUuids: [ALICE] }),
                    gmUser,
                )
            ).ok,
        ).toBe(true);
        expect(env.calls).toEqual([
            { kind: "grantItem", args: ["Item.sword", 1, ALICE] },
        ]);
    });

    it("adjusts the item found when it fired", async () => {
        const adjust: MilestoneAction = {
            id: "adj",
            kind: "ADJUST_PROGRESS",
            ref: { kind: "ITEM", id: "rep" },
            delta: 1,
        };
        const { backend, exec, get } = setup(
            [firesAt1(adjust)],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        await exec(use());
        expect(firing(get()).actions[0]!.held?.target).toEqual({
            store: WORLD_STORE,
            itemId: "rep",
        });
        // Now "rep" would be found in Alice's own store first.
        backend.stores.get(`actor:${ALICE}`)!.items.push(item({ id: "rep" }));
        expect((await exec(approve(firing(get()).id, "adj"), gmUser)).ok).toBe(
            true,
        );
        expect(deriveState(get("rep", WORLD_STORE)).value).toBe(1);
        expect(deriveState(get("rep")).value).toBe(0);
    });
});

describe("what a player's change to an actor's own items holds back", () => {
    const sword = grantTo("own", { type: "TRIGGERING_ACTOR" });
    const macro: MilestoneAction = {
        id: "macro",
        kind: "MACRO",
        macroUuid: "Macro.a",
        undoMacroUuid: null,
    };

    it("a grant of something the player can't see", async () => {
        const { env, exec, get } = setup([firesAt1(sword)]);
        env.hidden.add("Item.sword");
        await exec(use());
        expect(statusById(get())).toEqual({ own: "PENDING_APPROVAL" });
        expect(env.calls).toEqual([]);

        const byGM = setup([firesAt1(sword)]);
        byGM.env.hidden.add("Item.sword");
        await byGM.exec(use(), gmUser);
        expect(statusById(byGM.get())).toEqual({ own: "APPLIED" });
    });

    it("not a macro its GMs allowed for actors' items, unless the item needs approval", async () => {
        const { env, exec, get } = setup([firesAt1(macro)]);
        env.allowedMacros.add("Macro.a");
        await exec(use());
        expect(statusById(get())).toEqual({ macro: "APPLIED" });
        expect(env.calls).toEqual([
            { kind: "runMacro", args: ["Macro.a", false] },
        ]);

        const gated = setup([{ ...firesAt1(macro), approval: "GM" }]);
        gated.env.allowedMacros.add("Macro.a");
        await gated.exec(use());
        expect(statusById(gated.get())).toEqual({
            macro: "PENDING_APPROVAL",
        });
    });
});
