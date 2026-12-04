import { describe, expect, it, vi } from "vite-plus/test";
import { deriveState } from "../../../model/rules/derive";
import { band, item, milestone, skillMethod } from "../../helpers/fixtures";
import { gmUser, memoryEnv, player } from "../../helpers/memoryEnv";
import { MemoryBackend } from "../../helpers/MemoryBackend";
import type {
    MethodEventData,
    MilestoneAction,
    MilestoneEventData,
    StoreRef,
    TrackedItemData,
} from "../../../types/data";
import { WORLD_STORE } from "../../../model/storage/stores";
import {
    derivedIds,
    executeCommand,
    prepareCommand,
} from "../../../model/commands/execute";
import type {
    ClientRoll,
    Command,
    CommandResult,
    UseMethodCommand,
} from "../../../types/commands";
import { SerialQueue } from "../../../lib/SerialQueue";
import { CommandError } from "../../../model/commands/CommandError";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";

const ALICE = "Actor.alice";
const aliceStore: StoreRef = { kind: "ACTOR", actorUuid: ALICE };
const bobStore: StoreRef = { kind: "ACTOR", actorUuid: "Actor.bob" };

const actors = {
    [ALICE]: { name: "Alice", owners: ["user-a"] },
    "Actor.bob": { name: "Bob", owners: ["user-b"] },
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
    const backend = new MemoryBackend()
        .seed(aliceStore, items)
        .seed(WORLD_STORE, []);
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

const revert = (expectedEventId?: string): Command => ({
    type: "REVERT_LATEST",
    store: aliceStore,
    itemId: "item1",
    ...(expectedEventId !== undefined && { expectedEventId }),
});

function expectError(result: CommandResult, code: string) {
    expect(result.ok ? "ok" : result.error.code).toBe(code);
}

const grant: MilestoneAction = {
    id: "reward",
    kind: "GRANT_ITEM",
    sourceUuid: "Item.sword",
    quantity: 1,
    recipient: { type: "TRIGGERING_ACTOR" },
};

const withMilestone = (...actions: MilestoneAction[]) =>
    item({
        methods: [skillMethod()],
        milestones: [milestone({ at: 1, actions })],
    });

describe("follow-up effects", () => {
    it("runs macros and announcements only after the changes are saved", async () => {
        const { backend, env } = setup([
            withMilestone(
                {
                    id: "say",
                    kind: "ANNOUNCE",
                    message: "Done!",
                    audience: "PUBLIC",
                },
                {
                    id: "macro",
                    kind: "MACRO",
                    macroUuid: "Macro.a",
                    undoMacroUuid: null,
                },
            ),
        ]);
        // A GM's: a player's macro would wait for approval.
        const prepared = await prepareCommand(use(), gmUser, env);
        expect(prepared.result.ok).toBe(true);
        expect(backend.commits).toHaveLength(1);
        expect(env.calls).toEqual([]);

        expect(await prepared.followUp()).toEqual([]);
        expect(env.calls.map((c) => c.kind)).toEqual(["announce", "runMacro"]);
    });

    it("lets a milestone macro send a command through the same queue", async () => {
        const { env, get } = setup([
            withMilestone({
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: null,
            }),
        ]);
        const queue = new SerialQueue();
        let inner: CommandResult | null = null;
        env.effects.runMacro = async () => {
            inner = await queue.run(
                () =>
                    executeCommand(
                        {
                            type: "ADJUST",
                            store: aliceStore,
                            itemId: "item1",
                            delta: 2,
                        },
                        gmUser,
                        env,
                    ),
                1_000,
            );
        };
        const prepared = await queue.run(() =>
            prepareCommand(use(), gmUser, env),
        );
        await prepared.followUp();
        expect(inner).toMatchObject({ ok: true });
        expect(deriveState(get()).value).toBe(3);
    });

    it("reports a failing macro without undoing the saved change", async () => {
        const { env, exec, get } = setup([
            withMilestone({
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: null,
            }),
        ]);
        env.effects.runMacro = async () => {
            throw new Error("macro broke");
        };
        const result = await exec(use(), gmUser);
        expect(result.ok && result.warnings).toHaveLength(1);
        expect(deriveState(get()).value).toBe(1);
    });

    it("records a failed macro as failed, so a revert neither undoes nor refuses it", async () => {
        const { env, exec, get } = setup([
            withMilestone({
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: "Macro.undo",
            }),
        ]);
        env.effects.runMacro = async (uuid, ctx) => {
            env.calls.push({ kind: "runMacro", args: [uuid, ctx.undo] });
            if (!ctx.undo) throw new Error("macro broke");
        };
        await exec(use(), gmUser);
        const fired = get().history.find(
            (e): e is MilestoneEventData => e.kind === "MILESTONE",
        )!;
        expect(fired.actions[0]).toMatchObject({
            status: "FAILED",
            message: { key: "downtime-dnd5e.Error.Unexpected" },
        });

        env.calls.length = 0;
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(env.calls).toEqual([]);
    });

    it("records a macro that fails once approved on the approval", async () => {
        const { env, exec, get } = setup([
            withMilestone({
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: null,
            }),
        ]);
        env.approval = "GM";
        env.effects.runMacro = async () => {
            throw new Error("macro broke");
        };
        await exec(use());
        const fired = get().history.find((e) => e.kind === "MILESTONE")!;
        const approved = await exec(
            {
                type: "RESOLVE_APPROVAL",
                store: aliceStore,
                itemId: "item1",
                milestoneEventId: fired.id,
                actionId: "macro",
                approved: true,
            },
            gmUser,
        );
        expect(approved.ok && approved.warnings).toHaveLength(1);
        expect(get().history.at(-1)).toMatchObject({
            kind: "APPROVAL",
            result: { status: "FAILED" },
        });
        // Nothing ran, so nothing blocks the revert.
        expect((await exec(revert(), gmUser)).ok).toBe(true);
    });

    it("deletes the documents it granted when nothing could be saved", async () => {
        const { backend, env, exec } = setup([
            withMilestone(grant, {
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: null,
            }),
        ]);
        backend.commit = async () => {
            throw new Error("disk full");
        };
        expectError(await exec(use()), "FAILED");
        expect(env.calls).toEqual([
            {
                kind: "grantItem",
                args: ["Item.sword", 1, ALICE],
            },
            {
                kind: "deleteDocuments",
                args: [[`${ALICE}.Item.granted1`]],
            },
        ]);
    });

    it("says so when it can't delete them again", async () => {
        const { backend, env, exec } = setup([withMilestone(grant)]);
        backend.commit = async () => {
            throw new Error("disk full");
        };
        const refused = {
            key: "downtime-dnd5e.Effect.DeleteRefused",
            vars: { uuids: `${ALICE}.Item.granted1` },
        } as const;
        env.effects.deleteDocuments = async () => {
            throw new CommandError("FAILED", refused);
        };
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const result = await exec(use());
            expectError(result, "FAILED");
            expect(result.warnings).toEqual([
                {
                    key: "downtime-dnd5e.Error.CommandLeftDocuments",
                    vars: { error: refused },
                },
            ]);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });
});

describe("REVERT_LATEST", () => {
    const undoable = withMilestone(grant, {
        id: "macro",
        kind: "MACRO",
        macroUuid: "Macro.a",
        undoMacroUuid: "Macro.undo",
    });

    it("runs undo macros before deleting documents, and a failing one doesn't stop the revert", async () => {
        const { env, exec, get } = setup([undoable]);
        await exec(use(), gmUser);
        env.calls.length = 0;
        env.effects.runMacro = async (uuid, ctx) => {
            env.calls.push({ kind: "runMacro", args: [uuid, ctx.undo] });
            throw new Error("undo broke");
        };
        const result = await exec(revert(), gmUser);
        expect(result.ok && result.warnings).toHaveLength(1);
        expect(env.calls).toEqual([
            { kind: "runMacro", args: ["Macro.undo", true] },
            {
                kind: "deleteDocuments",
                args: [[`${ALICE}.Item.granted1`]],
            },
        ]);
        expect(deriveState(get()).value).toBe(0);
        expect(get().history.at(-1)).toMatchObject({ kind: "REVERT" });
    });

    it("still runs the undo macro of an action removed since", async () => {
        const { env, exec } = setup([undoable]);
        const contexts: unknown[] = [];
        env.effects.runMacro = async (uuid, ctx) => {
            env.calls.push({ kind: "runMacro", args: [uuid, ctx.undo] });
            contexts.push(ctx);
        };
        await exec(use(), gmUser);
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { milestones: [milestone({ at: 1, actions: [] })] },
            },
            gmUser,
        );
        env.calls.length = 0;
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(env.calls[0]).toEqual({
            kind: "runMacro",
            args: ["Macro.undo", true],
        });
        expect(contexts.at(-1)).toMatchObject({
            milestoneId: "ms1",
            action: null,
            undo: true,
        });
    });

    it("reverts a change whose adjustment of another store was never saved", async () => {
        const { backend, exec, get } = setup(
            [
                item({
                    methods: [skillMethod()],
                    milestones: [
                        milestone({
                            at: 1,
                            revertWithCause: true,
                            actions: [
                                {
                                    id: "adj",
                                    kind: "ADJUST_PROGRESS",
                                    ref: { kind: "ITEM", id: "rep" },
                                    delta: 1,
                                },
                            ],
                        }),
                    ],
                }),
            ],
            [[WORLD_STORE, [item({ id: "rep" })]]],
        );
        const commit = backend.commit.bind(backend);
        let worldFails = true;
        backend.commit = async (store, data) => {
            if (worldFails && store.kind === "WORLD")
                throw new Error("disk full");
            return commit(store, data);
        };
        expectError(await exec(use(), gmUser), "FAILED");
        worldFails = false;
        // The milestone was saved, its adjustment of "rep" wasn't.
        const fired = get().history.find(
            (e): e is MilestoneEventData => e.kind === "MILESTONE",
        )!;
        expect(fired.actions[0]!.adjustedEvent).not.toBeNull();
        expect(get("rep", WORLD_STORE).history).toEqual([]);

        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(deriveState(get()).value).toBe(0);
        expect(get("rep", WORLD_STORE).history).toEqual([]);
    });

    it("refuses when the latest change isn't the one the GM confirmed", async () => {
        const { exec, get } = setup([item({ methods: [skillMethod()] })]);
        const used = await exec(use());
        const eventId = used.ok ? used.eventIds[0]! : "";
        await exec(use());

        expectError(await exec(revert(eventId), gmUser), "BLOCKED");
        expect(deriveState(get()).value).toBe(2);

        const latest = get().history.at(-1)!.id;
        expect((await exec(revert(latest), gmUser)).ok).toBe(true);
        expect(deriveState(get()).value).toBe(1);
    });
});

describe("command ids", () => {
    it("derives Foundry-style ids from the sender and command id", () => {
        const next = derivedIds("user-a", "abcdefghijKLMNOPQRST");
        const [first, second] = [next(), next()];
        expect(first).toMatch(/^[a-z0-9]{10}000000$/);
        expect(second).toBe(`${first!.slice(0, 10)}000001`);
        // The same for every client; another sender's differ.
        expect(derivedIds("user-a", "abcdefghijKLMNOPQRST")()).toBe(first);
        expect(derivedIds("user-b", "abcdefghijKLMNOPQRST")()).not.toBe(first);
        // The sender doesn't pick them (they aren't its id's prefix).
        expect(first!.startsWith("abcdefghij")).toBe(false);
    });

    it("applies a command delivered twice only once", async () => {
        const { backend, env, exec, get } = setup([
            withMilestone(grant, {
                id: "macro",
                kind: "MACRO",
                macroUuid: "Macro.a",
                undoMacroUuid: null,
            }),
        ]);
        const command = { ...use(), commandId: "cmd0000001abcdef" };
        const first = await exec(command, gmUser);
        const second = await exec(command, gmUser);

        expect(first).toMatchObject({ ok: true });
        expect(second).toMatchObject({ ok: true, duplicate: true });
        // The events it appended, the method use first.
        expect(second.ok && second.eventIds[0]).toBe(
            first.ok && first.eventIds[0],
        );
        expect(get().history.filter((e) => e.kind === "METHOD")).toHaveLength(
            1,
        );
        expect(backend.commits).toHaveLength(1);
        expect(env.calls.map((c) => c.kind)).toEqual(["grantItem", "runMacro"]);
    });

    it("writes the same ids when two clients apply it at once", async () => {
        const { env, get } = setup([withMilestone(grant)]);
        const documentIds: (string | undefined)[] = [];
        env.effects.grantItem = async (_source, _quantity, actor, id) => {
            documentIds.push(id);
            return [`${actor}.Item.${id}`];
        };
        const command = { ...use(), commandId: "cmd0000002abcdef" };
        const results = await Promise.all([
            prepareCommand(command, player, env),
            prepareCommand(command, player, env),
        ]);
        expect(results.map((r) => r.result.ok)).toEqual([true, true]);
        expect(documentIds[0]).toBeDefined();
        expect(documentIds[1]).toBe(documentIds[0]);
        const methods = get().history.filter(
            (e): e is MethodEventData => e.kind === "METHOD",
        );
        expect(methods).toHaveLength(1);
        expect(methods[0]!.id).toBe(
            derivedIds(player.id, "cmd0000002abcdef")(),
        );
    });

    it("creates an item once when CREATE_ITEM is delivered twice", async () => {
        const { backend, exec } = setup([item()]);
        const command: Command = {
            type: "CREATE_ITEM",
            store: aliceStore,
            data: { name: "New" },
            commandId: "cmd0000003abcdef",
        };
        const first = await exec(command, gmUser);
        const second = await exec(command, gmUser);
        expect(first.ok && first.itemId).toBeTruthy();
        expect(second.ok && second.itemId).toBe(first.ok && first.itemId);
        expect(backend.stores.get(`actor:${ALICE}`)!.items).toHaveLength(2);
    });

    it("creates an item with a chosen id once when delivered twice", async () => {
        const { backend, exec } = setup([item()]);
        const command: Command = {
            type: "CREATE_ITEM",
            store: aliceStore,
            data: { id: "chosenId01", name: "New" },
            commandId: "cmd0000004abcdef",
        };
        expect(await exec(command, gmUser)).toMatchObject({
            itemId: "chosenId01",
        });
        expect(await exec(command, gmUser)).toMatchObject({
            itemId: "chosenId01",
        });
        expect(
            backend.stores.get(`actor:${ALICE}`)!.items.map((i) => i.id),
        ).toEqual(["item1", "chosenId01"]);
    });

    it("still gives a taken id a new one without a command id", async () => {
        const { backend, exec } = setup([item()]);
        const result = await exec(
            {
                type: "CREATE_ITEM",
                store: aliceStore,
                data: { id: "item1", name: "Copy" },
            },
            gmUser,
        );
        expect(result.ok && result.itemId).not.toBe("item1");
        expect(backend.stores.get(`actor:${ALICE}`)!.items).toHaveLength(2);
    });

    it("copies items once when TRANSFER (COPY) is delivered twice", async () => {
        const { backend, exec } = setup([item()]);
        const command: Command = {
            type: "TRANSFER",
            store: aliceStore,
            dest: aliceStore,
            mode: "COPY",
            itemIds: ["item1"],
            choices: {},
            commandId: "cmd0000005abcdef",
        };
        expect((await exec(command, gmUser)).ok).toBe(true);
        expect(await exec(command, gmUser)).toMatchObject({
            ok: true,
            duplicate: true,
        });
        expect(backend.stores.get(`actor:${ALICE}`)!.items).toHaveLength(2);
    });

    it("imports once when IMPORT_ITEMS is delivered twice", async () => {
        const { backend, exec } = setup([item()]);
        const command: Command = {
            type: "IMPORT_ITEMS",
            store: aliceStore,
            items: [item({ name: "Imported" })],
            categories: [],
            commandId: "cmd0000006abcdef",
        };
        expect(await exec(command, gmUser)).toMatchObject({ imported: 1 });
        expect(await exec(command, gmUser)).toMatchObject({
            duplicate: true,
        });
        expect(backend.stores.get(`actor:${ALICE}`)!.items).toHaveLength(2);
    });

    it("never keeps an unsafe requested item id on CREATE_ITEM", async () => {
        const existing = item();
        const { backend, exec } = setup([existing]);
        const result = await exec(
            {
                type: "CREATE_ITEM",
                store: aliceStore,
                data: { id: `${existing.id}.methods`, name: "Sneaky" },
            },
            gmUser,
        );
        expect(result.ok).toBe(true);
        const items = backend.stores.get(`actor:${ALICE}`)!.items;
        expect(items).toHaveLength(2);
        expect(items.every((i) => /^[A-Za-z0-9_-]+$/.test(i.id))).toBe(true);
    });

    it("rejects CREATE_ITEM history with unsafe event ids", async () => {
        const { exec } = setup([item()]);
        const create = (eventId: string) =>
            exec(
                {
                    type: "CREATE_ITEM",
                    store: aliceStore,
                    data: {
                        name: "New",
                        history: new HistoryBuilder().adjust(eventId, 1).events,
                    },
                },
                gmUser,
            );
        expect((await create("evtgood")).ok).toBe(true);
        expectError(await create("evt.bad"), "INVALID");
    });

    it("rejects malformed command ids", async () => {
        const { exec } = setup([item({ methods: [skillMethod()] })]);
        expectError(await exec({ ...use(), commandId: "short" }), "INVALID");
        expectError(
            await exec({ ...use(), commandId: "has spaces in it!" }),
            "INVALID",
        );
    });
});

describe("SET through the API", () => {
    const apiSet: Command = {
        type: "SET",
        store: aliceStore,
        itemId: "item1",
        value: 4,
        reason: "API",
    };

    it("is refused to owners on hidden items", async () => {
        const { exec, get } = setup([item({ hidden: true })]);
        expectError(await exec(apiSet), "FORBIDDEN");
        expect((await exec(apiSet, gmUser)).ok).toBe(true);
        expect(deriveState(get()).value).toBe(4);
    });

    it("is refused to owners on locked items", async () => {
        const { exec } = setup([item()]);
        await exec(
            {
                type: "SET_STATE",
                store: aliceStore,
                itemId: "item1",
                locked: true,
            },
            gmUser,
        );
        expectError(await exec(apiSet), "LOCKED");
    });
});

describe("UPDATE_ITEM", () => {
    it("keeps the set-aside records and still refuses new broken ones", async () => {
        const record = {
            path: "methods[0]",
            reason: "broken",
            raw: { kind: "OLD" },
        };
        const { exec, get } = setup([item({ quarantine: [record] })]);
        const update = (changes: Record<string, unknown>) =>
            exec(
                {
                    type: "UPDATE_ITEM",
                    store: aliceStore,
                    itemId: "item1",
                    changes: changes as never,
                },
                gmUser,
            );

        expectError(
            await update({ quarantine: [], methods: [{ kind: "NOPE" }] }),
            "INVALID",
        );
        expect((await update({ name: "Renamed", quarantine: [] })).ok).toBe(
            true,
        );
        expect(get()).toMatchObject({ name: "Renamed", quarantine: [record] });
    });

    it("clamps progress only when the bounds change", async () => {
        // Older data: recorded above today's maximum.
        const history = new HistoryBuilder({ target: 20, min: 0, max: 20 }).set(
            "s1",
            15,
        ).events;
        const { exec, get } = setup([item({ history })]);
        const update = (changes: Record<string, unknown>) =>
            exec(
                {
                    type: "UPDATE_ITEM",
                    store: aliceStore,
                    itemId: "item1",
                    changes: changes as never,
                },
                gmUser,
            );

        await update({ name: "Renamed" });
        expect(get().history).toHaveLength(1);

        await update({ progress: { target: 12, min: 0, max: 12 } });
        expect(get().history).toHaveLength(2);
        expect(get().history.at(-1)).toMatchObject({ kind: "SET", value: 12 });
    });
});

describe("MOVE_METHOD", () => {
    const moveToBob: Command = {
        type: "MOVE_METHOD",
        store: aliceStore,
        itemId: "item1",
        methodId: "m2",
        dest: bobStore,
        destItemId: "target",
        index: 0,
        copy: false,
    };
    const stores = () =>
        setup(
            [
                item({
                    methods: [
                        skillMethod({ id: "m1" }),
                        skillMethod({
                            id: "m2",
                            results: { bands: [band("pass", 1)] },
                        }),
                    ],
                }),
            ],
            [[bobStore, [item({ id: "target", methods: [] })]]],
        );

    it("writes the store that gains the method before the one that loses it", async () => {
        const { backend, exec } = stores();
        expect((await exec(moveToBob, gmUser)).ok).toBe(true);
        expect(backend.commits.map((c) => c.store)).toEqual([
            bobStore,
            aliceStore,
        ]);
    });

    it("leaves the method where it was if the destination can't be written", async () => {
        const { backend, exec, get } = stores();
        const commit = backend.commit.bind(backend);
        backend.commit = async (store, data) => {
            if (store.kind === "ACTOR" && store.actorUuid === "Actor.bob")
                throw new Error("no permission");
            return commit(store, data);
        };
        expectError(await exec(moveToBob, gmUser), "FAILED");
        expect(get().methods.map((m) => m.id)).toEqual(["m1", "m2"]);
    });
});
