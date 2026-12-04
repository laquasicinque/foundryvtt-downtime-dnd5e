/**
 * Game-rule behaviour of executed commands: repeating milestones, who
 * receives milestone actions, reverting chained adjustments and bounds.
 */
import { describe, expect, it } from "vite-plus/test";
import { deriveState } from "../../../model/rules/derive";
import { gm, item, milestone, skillMethod } from "../../helpers/fixtures";
import {
    gmUser,
    memoryEnv,
    otherPlayer,
    player,
} from "../../helpers/memoryEnv";
import { MemoryBackend } from "../../helpers/MemoryBackend";
import type {
    ManualMethodData,
    MilestoneAction,
    MilestoneData,
    MilestoneEventData,
    Recipient,
    StoreRef,
    TrackedItemData,
} from "../../../types/data";
import { WORLD_STORE } from "../../../model/storage/stores";
import { executeCommand } from "../../../model/commands/execute";
import { syncCompletionMilestones } from "../../../model/authoring/editing";
import type {
    ClientRoll,
    Command,
    UseMethodCommand,
} from "../../../types/commands";

const ALICE = "Actor.alice";
const BOB = "Actor.bob";
const aliceStore: StoreRef = { kind: "ACTOR", actorUuid: ALICE };

const actors = {
    [ALICE]: { name: "Alice", owners: ["user-a"] },
    [BOB]: { name: "Bob", owners: ["user-b"] },
};

const roll = (total: number): ClientRoll => ({
    formula: "1d20 + 5",
    total,
    natural: 10,
    activityDc: null,
    rolled: { kind: "SKILL", key: "ath", label: "Athletics" },
    rollMode: "publicroll",
    messageId: null,
});

const use = (overrides: Partial<UseMethodCommand> = {}): Command => ({
    type: "USE_METHOD",
    store: aliceStore,
    itemId: "item1",
    methodId: "m1",
    actorUuid: ALICE,
    roll: roll(12),
    ...overrides,
});

const manual: ManualMethodData = {
    id: "log",
    kind: "MANUAL",
    name: "Log hours",
    description: "",
    img: null,
    hidden: false,
    requirements: [],
    usage: null,
    gmOnly: false,
};

function setup(
    items: TrackedItemData[],
    store: StoreRef = aliceStore,
    extraStores: [StoreRef, TrackedItemData[]][] = [],
) {
    const backend = new MemoryBackend().seed(store, items);
    for (const [ref, storeItems] of extraStores) backend.seed(ref, storeItems);
    if (
        store.kind !== "WORLD" &&
        !extraStores.some(([r]) => r.kind === "WORLD")
    )
        backend.seed(WORLD_STORE, []);
    const env = memoryEnv(backend, actors);
    const exec = (command: Command, user = player) =>
        executeCommand(command, user, env);
    const get = (id = "item1", ref = store) => backend.item(ref, id)!;
    return { backend, env, exec, get };
}

const grant = (recipient: Recipient): MilestoneAction => ({
    id: "reward",
    kind: "GRANT_ITEM",
    sourceUuid: "Compendium.items.Item.reward",
    quantity: 1,
    recipient,
});

const contributors = (
    window: "ALL_TIME" | "SINCE_LAST_FIRE",
    selection: "AUTO" | "GM_PICKS" = "AUTO",
): Recipient => ({
    type: "CONTRIBUTORS",
    selection,
    filter: { window, minNet: null, minAttempts: null, methodIds: [] },
});

const milestoneEvents = (data: TrackedItemData) =>
    data.history.filter((e): e is MilestoneEventData => e.kind === "MILESTONE");

const granted = (calls: { kind: string; args: unknown[] }[]) =>
    calls.filter((c) => c.kind === "grantItem").map((c) => c.args[2]);

describe("repeating (EVERY) milestones", () => {
    const batch: MilestoneData = milestone({
        id: "batch",
        at: 8,
        match: "EVERY",
        maxTimes: null,
        actions: [
            { id: "note", kind: "ANNOUNCE", message: null, audience: "GM" },
        ],
    });
    const repeating = (milestones = [batch]) =>
        item({
            progress: { target: null, min: 0, max: null },
            methods: [manual],
            milestones,
        });
    const log = (amount: number) =>
        use({ methodId: "log", roll: null, amount });
    const adjust = (delta: number): Command => ({
        type: "ADJUST",
        store: aliceStore,
        itemId: "item1",
        delta,
    });
    const fires = (data: TrackedItemData) =>
        deriveState(data).milestoneFires.batch ?? 0;

    it("doesn't pay a batch twice when progress is nudged down and back up", async () => {
        const { exec, get } = setup([repeating()]);
        await exec(log(8));
        await exec(adjust(-1), gmUser);
        await exec(adjust(1), gmUser);
        expect(fires(get())).toBe(1);
        await exec(log(8));
        expect(fires(get())).toBe(2);
    });

    it("pays new batches after a SET lowers progress", async () => {
        const { exec, get } = setup([repeating()]);
        await exec(log(16));
        await exec(
            { type: "SET", store: aliceStore, itemId: "item1", value: 0 },
            gmUser,
        );
        await exec(log(8));
        expect(fires(get())).toBe(3);
        await exec(log(16));
        expect(fires(get())).toBe(5);
    });

    it("pays at the new step after the step size changes", async () => {
        const { exec, get } = setup([repeating()]);
        await exec(log(16));
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { milestones: [{ ...batch, at: 16 }] },
            },
            gmUser,
        );
        await exec(log(16));
        expect(fires(get())).toBe(3);
    });

    it("pays again after the payout is reverted with its cause", async () => {
        const { exec, get } = setup([repeating()]);
        await exec(log(8));
        await exec(
            { type: "REVERT_LATEST", store: aliceStore, itemId: "item1" },
            gmUser,
        );
        expect(deriveState(get())).toMatchObject({ value: 0, peak: 0 });
        await exec(log(8));
        expect(fires(get())).toBe(1);
    });

    it("doesn't pay again after an owner's API SET down and back up", async () => {
        const { exec, get } = setup([repeating()]);
        const apiSet = (value: number): Command => ({
            type: "SET",
            store: aliceStore,
            itemId: "item1",
            value,
            reason: "API",
        });
        await exec(log(16));
        expect((await exec(apiSet(0))).ok).toBe(true);
        expect((await exec(apiSet(15))).ok).toBe(true);
        await exec(log(1));
        expect(fires(get())).toBe(2);
        expect(deriveState(get())).toMatchObject({
            value: 16,
            peak: 16,
            pendingApprovals: [],
        });
        await exec(log(8));
        expect(fires(get())).toBe(3);
    });

    it("keeps a payout kept on revert paid, so redoing the progress doesn't pay again", async () => {
        const kept = { ...batch, id: "kept", revertWithCause: false };
        const { exec, get } = setup([repeating([kept, batch])]);
        const counts = () => deriveState(get()).milestoneFires;
        await exec(log(8));
        await exec(
            { type: "REVERT_LATEST", store: aliceStore, itemId: "item1" },
            gmUser,
        );
        expect(counts()).toEqual({ kept: 1 });
        await exec(log(8));
        // The kept one already paid for 8; the reverted one pays again.
        expect(counts()).toEqual({ kept: 1, batch: 1 });
        await exec(log(8));
        expect(counts()).toEqual({ kept: 2, batch: 2 });
    });

    it("pays the batches a raised minimum jumps over, once", async () => {
        const done = milestone({
            id: "done",
            at: 3,
            actions: [{ id: "c", kind: "COMPLETE" }],
        });
        const { exec, get } = setup([repeating([batch, done])]);
        await exec(adjust(2), gmUser);
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { progress: { target: null, min: 17, max: null } },
            },
            gmUser,
        );
        expect(get().history.find((e) => e.kind === "SET")).toMatchObject({
            reason: "BOUNDS",
            before: 2,
            value: 17,
        });
        expect(deriveState(get())).toMatchObject({
            value: 17,
            completed: true,
            milestoneFires: { batch: 2, done: 1 },
        });
        await exec(log(7));
        expect(fires(get())).toBe(3);
    });

    it("doesn't pay again above a maximum lowered and raised back", async () => {
        const { exec, get } = setup([repeating()]);
        const bounds = (max: number | null): Command => ({
            type: "UPDATE_ITEM",
            store: aliceStore,
            itemId: "item1",
            changes: { progress: { target: null, min: 0, max } },
        });
        await exec(log(16));
        await exec(bounds(8), gmUser);
        await exec(bounds(null), gmUser);
        expect(deriveState(get())).toMatchObject({ value: 8, peak: 16 });
        await exec(log(8));
        expect(fires(get())).toBe(2);
        await exec(log(8));
        expect(fires(get())).toBe(3);
    });

    it("gives contributors since the last batch every batch of one change", async () => {
        const world = item({
            progress: { target: null, min: 0, max: null },
            methods: [manual],
            milestones: [
                {
                    ...batch,
                    actions: [grant(contributors("SINCE_LAST_FIRE"))],
                },
            ],
        });
        const { exec, get, env } = setup([world], WORLD_STORE);
        await exec({ ...log(16), store: WORLD_STORE });
        const fired = milestoneEvents(get("item1", WORLD_STORE));
        expect(fired.map((e) => e.actions[0]!.status)).toEqual([
            "APPLIED",
            "APPLIED",
        ]);
        expect(granted(env.calls)).toEqual([ALICE, ALICE]);
    });
});

describe("CONTRIBUTORS recipients approved later", () => {
    const worldItem = (window: "ALL_TIME" | "SINCE_LAST_FIRE") =>
        item({
            methods: [skillMethod()],
            milestones: [
                milestone({
                    at: 1,
                    actions: [grant(contributors(window))],
                }),
            ],
        });
    const useAs = (actorUuid: string): Command =>
        use({ store: WORLD_STORE, actorUuid });
    const approve = (milestoneEventId: string): Command => ({
        type: "RESOLVE_APPROVAL",
        store: WORLD_STORE,
        itemId: "item1",
        milestoneEventId,
        actionId: "reward",
        approved: true,
    });

    it.each(["ALL_TIME", "SINCE_LAST_FIRE"] as const)(
        "counts contributors as of the firing (%s)",
        async (window) => {
            const { exec, get, env } = setup([worldItem(window)], WORLD_STORE);
            env.approval = "GM";
            await exec(useAs(ALICE));
            // Bob joins after the milestone fired, before the GM approves.
            await exec(useAs(BOB), otherPlayer);
            const [fired] = milestoneEvents(get("item1", WORLD_STORE));
            expect(fired!.actions[0]!.status).toBe("PENDING_APPROVAL");

            expect((await exec(approve(fired!.id), gmUser)).ok).toBe(true);
            expect(get("item1", WORLD_STORE).history.at(-1)).toMatchObject({
                kind: "APPROVAL",
                result: { status: "APPLIED", recipientUuids: [ALICE] },
            });
            expect(granted(env.calls)).toEqual([ALICE]);
        },
    );
});

describe("reverting a chained adjustment on its own", () => {
    it("doesn't block reverting the change that caused it", async () => {
        const source = item({
            id: "A",
            milestones: [
                milestone({
                    at: 1,
                    actions: [
                        {
                            id: "adj",
                            kind: "ADJUST_PROGRESS",
                            ref: { kind: "ITEM", id: "B" },
                            delta: 2,
                        },
                    ],
                }),
            ],
        });
        const { exec, get } = setup([source, item({ id: "B" })]);
        const revert = (itemId: string) =>
            exec({ type: "REVERT_LATEST", store: aliceStore, itemId }, gmUser);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "A", delta: 1 },
            gmUser,
        );
        expect((await revert("B")).ok).toBe(true);
        expect((await revert("A")).ok).toBe(true);
        expect(deriveState(get("A")).value).toBe(0);
        expect(deriveState(get("B")).value).toBe(0);
    });

    it("reverts past an edit of the adjusted item since", async () => {
        const source = item({
            id: "A",
            milestones: [
                milestone({
                    at: 1,
                    actions: [
                        {
                            id: "adj",
                            kind: "ADJUST_PROGRESS",
                            ref: { kind: "ITEM", id: "B" },
                            delta: 6,
                        },
                    ],
                }),
            ],
        });
        const { exec, get } = setup([source, item({ id: "B" })]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "A", delta: 1 },
            gmUser,
        );
        // B's maximum lowered below what A's milestone gave it.
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "B",
                changes: { progress: { target: 4, min: 0, max: 4 } },
            },
            gmUser,
        );
        expect(deriveState(get("B")).value).toBe(4);
        expect(
            (
                await exec(
                    { type: "REVERT_LATEST", store: aliceStore, itemId: "A" },
                    gmUser,
                )
            ).ok,
        ).toBe(true);
        expect(deriveState(get("A")).value).toBe(0);
        expect(deriveState(get("B"))).toMatchObject({ value: 0, rawValue: 0 });
        expect(get("B").history.at(-1)).toMatchObject({ kind: "REVERT" });
    });
});

describe("GM changes on an actor's item", () => {
    const rewarding = () =>
        item({
            milestones: [
                milestone({
                    at: 1,
                    actions: [grant({ type: "TRIGGERING_ACTOR" })],
                }),
            ],
        });

    it("count the item's actor as the triggering actor (ADJUST)", async () => {
        const { exec, get, env } = setup([rewarding()]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "item1", delta: 1 },
            gmUser,
        );
        expect(milestoneEvents(get())[0]!.actions[0]!.status).toBe("APPLIED");
        expect(granted(env.calls)).toEqual([ALICE]);
    });

    it("count the item's actor as the triggering actor (SET)", async () => {
        const { exec, get, env } = setup([rewarding()]);
        await exec(
            { type: "SET", store: aliceStore, itemId: "item1", value: 1 },
            gmUser,
        );
        expect(milestoneEvents(get())[0]!.actions[0]!.status).toBe("APPLIED");
        expect(granted(env.calls)).toEqual([ALICE]);
    });

    it("hold rewards for the GM when an owner sets progress through the API", async () => {
        const { exec, get, env } = setup([rewarding()]);
        const result = await exec({
            type: "SET",
            store: aliceStore,
            itemId: "item1",
            value: 1,
            reason: "API",
        });
        expect(result.ok).toBe(true);
        expect(milestoneEvents(get())[0]!.actions[0]!.status).toBe(
            "PENDING_APPROVAL",
        );
        expect(granted(env.calls)).toEqual([]);
    });
});

describe("bounds shrinking below progress", () => {
    it("records the clamp, so later changes, milestones and the value agree", async () => {
        const exact = milestone({
            id: "exact",
            at: 7,
            match: "EXACT",
            maxTimes: null,
        });
        const { exec, get } = setup([
            item({
                progress: { target: 20, min: 0, max: 20 },
                milestones: [exact],
            }),
        ]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "item1", delta: 15 },
            gmUser,
        );
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { progress: { target: 10, min: 0, max: 10 } },
            },
            gmUser,
        );
        expect(get().history.at(-1)).toMatchObject({
            kind: "SET",
            reason: "BOUNDS",
            value: 10,
            before: 15,
        });
        expect(deriveState(get()).rawValue).toBe(10);

        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "item1", delta: -3 },
            gmUser,
        );
        const adjusted = get().history.findLast((e) => e.kind === "ADJUST");
        expect(adjusted).toMatchObject({ progress: { before: 10, after: 7 } });
        expect(deriveState(get())).toMatchObject({
            value: 7,
            rawValue: 7,
            milestoneFires: { exact: 1 },
        });
    });

    it("adds nothing when progress is already within the new bounds", async () => {
        const { exec, get } = setup([item()]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "item1", delta: 4 },
            gmUser,
        );
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { progress: { target: 8, min: 0, max: 8 } },
            },
            gmUser,
        );
        expect(get().history.map((e) => e.kind)).toEqual(["ADJUST"]);
    });

    const adjust = (delta: number, itemId = "item1"): Command => ({
        type: "ADJUST",
        store: aliceStore,
        itemId,
        delta,
    });
    const revert = (itemId = "item1"): Command => ({
        type: "REVERT_LATEST",
        store: aliceStore,
        itemId,
    });
    const revertExpecting = (expectedEventId: string): Command => ({
        type: "REVERT_LATEST",
        store: aliceStore,
        itemId: "item1",
        expectedEventId,
    });

    const bounds = (max: number): Command => ({
        type: "UPDATE_ITEM",
        store: aliceStore,
        itemId: "item1",
        changes: { progress: { target: 10, min: 0, max } },
    });
    const editNotRevertable = {
        ok: false,
        error: {
            code: "BLOCKED",
            message: { key: "downtime-dnd5e.Error.EditNotRevertable" },
        },
    };

    it("doesn't revert the clamp on its own, but reverts past it to where the clamp puts progress", async () => {
        const exact = milestone({
            id: "exact",
            at: 7,
            match: "EXACT",
            maxTimes: null,
        });
        const { exec, get } = setup([
            item({
                progress: { target: 20, min: 0, max: 20 },
                milestones: [exact],
            }),
        ]);
        await exec(adjust(15), gmUser);
        await exec(adjust(-3), gmUser);
        await exec(bounds(10), gmUser);
        const clamp = get().history.at(-1)!;
        expect(clamp).toMatchObject({
            kind: "SET",
            reason: "BOUNDS",
            before: 12,
            value: 10,
            bounds: { min: 0, max: 10 },
        });
        expect(await exec(revertExpecting(clamp.id), gmUser)).toMatchObject(
            editNotRevertable,
        );
        // Raised again: progress stays where the clamp put it.
        await exec(bounds(20), gmUser);
        expect(get().history.at(-1)!.id).toBe(clamp.id);

        // As if the -3 never happened: 15, clamped to 10 by the edit.
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(deriveState(get())).toMatchObject({ value: 10, rawValue: 10 });
        expect(deriveState(get()).effectiveEvents).toContainEqual(clamp);

        await exec(adjust(-3), gmUser);
        expect(
            get().history.findLast((e) => e.kind === "ADJUST"),
        ).toMatchObject({ progress: { before: 10, after: 7 } });
        expect(deriveState(get())).toMatchObject({
            value: 7,
            rawValue: 7,
            milestoneFires: { exact: 1 },
        });
        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(deriveState(get())).toMatchObject({
            value: 10,
            rawValue: 10,
            milestoneFires: {},
        });

        expect((await exec(revert(), gmUser)).ok).toBe(true);
        expect(deriveState(get())).toMatchObject({ value: 0, rawValue: 0 });
        // Only the edit's SET is left.
        expect(await exec(revert(), gmUser)).toMatchObject(editNotRevertable);
    });

    it("keeps changes and the value in step after an older decrease is reverted", async () => {
        const { exec, get } = setup([
            item({ progress: { target: 20, min: 0, max: null } }),
        ]);
        await exec(adjust(15), gmUser);
        await exec(adjust(-5), gmUser);
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { progress: { target: 12, min: 0, max: 12 } },
            },
            gmUser,
        );
        await exec(revert(), gmUser);
        expect(deriveState(get())).toMatchObject({ value: 12, rawValue: 15 });
        await exec(adjust(-2), gmUser);
        expect(get().history.at(-1)).toMatchObject({
            progress: { before: 12, after: 10 },
        });
        expect(deriveState(get())).toMatchObject({ value: 10, rawValue: 10 });
    });

    describe("reverting a change before a raised minimum", () => {
        const passed = milestone({ id: "passed", at: 5, actions: [] });
        const batch = milestone({
            id: "batch",
            at: 2,
            match: "EVERY",
            maxTimes: null,
            actions: [],
        });
        const raiseMin = (min: number): Command => ({
            type: "UPDATE_ITEM",
            store: aliceStore,
            itemId: "item1",
            changes: { progress: { target: 10, min, max: 10 } },
        });

        it("keeps what the minimum jumps progress over without it", async () => {
            const { exec, get } = setup([
                item({ milestones: [passed, batch] }),
            ]);
            await exec(adjust(3), gmUser);
            await exec(adjust(4), gmUser);
            await exec(raiseMin(8), gmUser);
            const edit = get().history.findLast((e) => e.kind === "SET")!;
            expect(edit).toMatchObject({
                reason: "BOUNDS",
                before: 7,
                value: 8,
            });
            const fired = { passed: 1, batch: 4 };
            expect(deriveState(get()).milestoneFires).toEqual(fired);

            // As if the 4 never happened: the minimum jumps progress from 3
            // to 8, past 5 and the batches at 4, 6 and 8, as the edit's.
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(get().history.at(-1)).toMatchObject({
                kind: "REVERT",
                revertedMilestoneEventIds: [],
            });
            expect(deriveState(get())).toMatchObject({
                value: 8,
                milestoneFires: fired,
            });
            expect(
                milestoneEvents(get())
                    .filter((e) => e.causeEventId === edit.id)
                    .map((e) => e.batchAt ?? e.milestoneId),
            ).toEqual(["passed", 4, 6, 8]);

            // And from 0 without the 3, past the batch at 2 too.
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(get().history.at(-1)).toMatchObject({
                revertedMilestoneEventIds: [],
            });
            expect(deriveState(get())).toMatchObject({
                value: 8,
                milestoneFires: fired,
            });
            expect(
                milestoneEvents(get()).every((e) => e.causeEventId === edit.id),
            ).toBe(true);
        });

        it("also when the edit recorded no SET (progress was above it): the revert records it", async () => {
            const { exec, get } = setup([
                item({ milestones: [passed, batch] }),
            ]);
            await exec(adjust(3), gmUser);
            await exec(adjust(4), gmUser);
            await exec(raiseMin(6), gmUser);
            expect(get().history.some((e) => e.kind === "SET")).toBe(false);

            expect((await exec(revert(), gmUser)).ok).toBe(true);
            const [set, reverting] = get().history.slice(-2);
            expect(set).toMatchObject({
                kind: "SET",
                reason: "BOUNDS",
                before: 3,
                value: 6,
                bounds: { min: 6, max: 10 },
            });
            expect(reverting).toMatchObject({
                kind: "REVERT",
                revertedMilestoneEventIds: [],
            });
            expect(deriveState(get())).toMatchObject({
                value: 6,
                rawValue: 6,
                milestoneFires: { passed: 1, batch: 3 },
            });
            expect(
                milestoneEvents(get())
                    .filter((e) => e.causeEventId === set!.id)
                    .map((e) => e.batchAt ?? e.milestoneId),
            ).toEqual(["passed", 4, 6]);
        });

        it("records nothing more when nothing it jumps over was reached", async () => {
            const { exec, get } = setup([item({ milestones: [passed] })]);
            await exec(adjust(6), gmUser);
            await exec(raiseMin(2), gmUser);
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(get().history.map((e) => e.kind)).toEqual([
                "ADJUST",
                "MILESTONE",
                "REVERT",
            ]);
            expect(deriveState(get())).toMatchObject({
                value: 2,
                milestoneFires: {},
            });
        });
    });

    it("takes back an EXACT firing of an edit's clamp that no longer lands on it", async () => {
        const exact = milestone({
            id: "exact",
            at: 5,
            match: "EXACT",
            maxTimes: null,
            actions: [],
        });
        const run = async (first: number, second: number) => {
            const { exec, get } = setup([
                item({
                    progress: { target: 20, min: 0, max: 20 },
                    milestones: [exact],
                }),
            ]);
            await exec(adjust(first), gmUser);
            await exec(adjust(second), gmUser);
            await exec(bounds(5), gmUser);
            expect(get().history.at(-2)).toMatchObject({
                kind: "SET",
                reason: "BOUNDS",
                value: 5,
            });
            expect(get().history.at(-1)).toMatchObject({ kind: "MILESTONE" });
            const edited = get().history.at(-1)!.id;
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            return { state: deriveState(get()), edited, get };
        };
        // Without the 4, progress (5) is on it already: the clamp lands nowhere.
        const landed = await run(5, 4);
        expect(landed.state).toMatchObject({
            value: 5,
            milestoneFires: { exact: 1 },
        });
        expect(landed.get().history.at(-1)).toMatchObject({
            revertedMilestoneEventIds: [landed.edited],
        });
        // Without the 3, the clamp still takes 6 to 5.
        const still = await run(6, 3);
        expect(still.state).toMatchObject({
            value: 5,
            milestoneFires: { exact: 1 },
        });
        expect(still.get().history.at(-1)).toMatchObject({
            revertedMilestoneEventIds: [],
        });
    });

    describe("lowering the target below progress completes the item", () => {
        const lowerTarget = (
            data: TrackedItemData,
            target: number,
        ): Command => {
            const edited = syncCompletionMilestones(
                { ...data, progress: { ...data.progress, target } },
                data.progress.target,
            );
            return {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: data.id,
                changes: {
                    progress: edited.progress,
                    milestones: edited.milestones,
                },
            };
        };

        it("with the maximum following the target", async () => {
            const { exec, get } = setup([
                item({ milestones: [milestone({ id: "done" })] }),
            ]);
            await exec(adjust(8), gmUser);
            await exec(lowerTarget(get(), 5), gmUser);
            expect(get().history.find((e) => e.kind === "SET")).toMatchObject({
                reason: "BOUNDS",
                before: 8,
                value: 5,
            });
            expect(deriveState(get())).toMatchObject({
                value: 5,
                completed: true,
                milestoneFires: { done: 1 },
            });
            await exec(adjust(1), gmUser);
            expect(deriveState(get())).toMatchObject({
                value: 5,
                completed: true,
                milestoneFires: { done: 1 },
            });
        });

        it("without a maximum; reverting the progress that reached it takes the completion back", async () => {
            const { exec, get } = setup([
                item({
                    progress: { target: 10, min: 0, max: null },
                    milestones: [milestone({ id: "done" })],
                }),
            ]);
            await exec(adjust(6), gmUser);
            await exec(adjust(2), gmUser);
            await exec(lowerTarget(get(), 5), gmUser);
            const edit = get().history.find((e) => e.kind === "SET")!;
            expect(edit).toMatchObject({
                reason: "BOUNDS",
                before: 8,
                value: 8,
            });
            expect(deriveState(get())).toMatchObject({
                value: 8,
                completed: true,
                milestoneFires: { done: 1 },
            });
            await exec(adjust(1), gmUser);
            expect(deriveState(get())).toMatchObject({
                value: 9,
                completed: true,
                milestoneFires: { done: 1 },
            });
            expect(await exec(revertExpecting(edit.id), gmUser)).toMatchObject(
                editNotRevertable,
            );

            await exec(revert(), gmUser);
            // Progress left still reaches it: it stays.
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(deriveState(get())).toMatchObject({
                value: 6,
                completed: true,
                milestoneFires: { done: 1 },
            });
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(deriveState(get())).toMatchObject({
                value: 0,
                completed: false,
                milestoneFires: {},
            });
            const reverting = get().history.at(-1);
            expect(reverting).toMatchObject({
                kind: "REVERT",
                revertedMilestoneEventIds: [
                    get().history.find((e) => e.kind === "MILESTONE")!.id,
                ],
            });
            // So reaching it again completes the item again.
            await exec(adjust(5), gmUser);
            expect(deriveState(get())).toMatchObject({
                completed: true,
                milestoneFires: { done: 1 },
            });
        });

        it("after it completed: reverting the progress that completed it keeps the completion while the lowered target still is reached", async () => {
            const { exec, get } = setup([
                item({ milestones: [milestone({ id: "done" })] }),
            ]);
            for (const delta of [3, 3, 4]) await exec(adjust(delta), gmUser);
            expect(deriveState(get()).completed).toBe(true);
            await exec(lowerTarget(get(), 6), gmUser);
            const edit = get().history.at(-1)!;
            expect(edit).toMatchObject({
                kind: "SET",
                reason: "BOUNDS",
                before: 10,
                value: 6,
            });

            // As if the 4 never happened: 6 of 6, which the edit completes.
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(deriveState(get())).toMatchObject({
                value: 6,
                completed: true,
                milestoneFires: { done: 1 },
            });
            const fired = milestoneEvents(get())[0]!;
            expect(fired).toMatchObject({
                causeEventId: edit.id,
                milestone: { at: 6 },
            });
            expect(get().history.at(-1)).toMatchObject({
                kind: "REVERT",
                revertedMilestoneEventIds: [],
            });

            // Without the second 3 it isn't (3 of 6): the completion goes,
            // and reaching 6 again completes it again.
            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(deriveState(get())).toMatchObject({
                value: 3,
                completed: false,
                milestoneFires: {},
            });
            expect(get().history.at(-1)).toMatchObject({
                kind: "REVERT",
                revertedMilestoneEventIds: [fired.id],
            });
            await exec(adjust(3), gmUser);
            expect(deriveState(get())).toMatchObject({
                value: 6,
                completed: true,
                milestoneFires: { done: 1 },
            });
        });

        it("also when the edit recorded no SET (no maximum): the revert records it", async () => {
            const { exec, get } = setup([
                item({
                    progress: { target: 10, min: 0, max: null },
                    milestones: [milestone({ id: "done" })],
                }),
            ]);
            for (const delta of [3, 3, 4]) await exec(adjust(delta), gmUser);
            await exec(lowerTarget(get(), 6), gmUser);
            // Progress didn't move and the item was complete: nothing to record.
            expect(get().history.some((e) => e.kind === "SET")).toBe(false);

            expect((await exec(revert(), gmUser)).ok).toBe(true);
            const [set, reverting] = get().history.slice(-2);
            expect(set).toMatchObject({
                kind: "SET",
                reason: "BOUNDS",
                before: 6,
                value: 6,
                bounds: { min: 0, max: null },
            });
            expect(reverting).toMatchObject({
                kind: "REVERT",
                revertedMilestoneEventIds: [],
            });
            expect(milestoneEvents(get())[0]).toMatchObject({
                causeEventId: set!.id,
                milestone: { at: 6 },
            });
            expect(deriveState(get())).toMatchObject({
                value: 6,
                completed: true,
                milestoneFires: { done: 1 },
            });

            expect((await exec(revert(), gmUser)).ok).toBe(true);
            expect(deriveState(get())).toMatchObject({
                value: 3,
                completed: false,
                milestoneFires: {},
            });
        });

        it("not once the item is complete", async () => {
            const { exec, get } = setup([
                item({
                    progress: { target: 10, min: 0, max: null },
                    milestones: [milestone({ id: "done" })],
                }),
            ]);
            await exec(adjust(8), gmUser);
            await exec(
                {
                    type: "SET_STATE",
                    store: aliceStore,
                    itemId: "item1",
                    completed: true,
                },
                gmUser,
            );
            await exec(lowerTarget(get(), 5), gmUser);
            expect(get().history.map((e) => e.kind)).toEqual([
                "ADJUST",
                "STATE",
            ]);
            expect(deriveState(get()).milestoneFires).toEqual({});
        });

        it("doesn't fire again a milestone that already fired, or catch up EVERY batches", async () => {
            const batch = milestone({
                id: "batch",
                at: 4,
                match: "EVERY",
                maxTimes: null,
                actions: [],
            });
            const { exec, get } = setup([
                item({
                    progress: { target: null, min: 0, max: null },
                    milestones: [milestone({ id: "half", at: 3 }), batch],
                }),
            ]);
            await exec(adjust(5), gmUser);
            expect(deriveState(get()).milestoneFires).toEqual({
                half: 1,
                batch: 1,
            });
            await exec(
                {
                    type: "UPDATE_ITEM",
                    store: aliceStore,
                    itemId: "item1",
                    changes: {
                        milestones: [
                            milestone({ id: "half", at: 2 }),
                            { ...batch, at: 2 },
                        ],
                    },
                },
                gmUser,
            );
            expect(get().history.map((e) => e.kind)).toEqual([
                "ADJUST",
                "MILESTONE",
                "MILESTONE",
            ]);
        });
    });

    it("catches up completion milestones only: other CROSS ones wait, EXACT fires only when the clamp lands on it", async () => {
        const exact = (id: string, at: number) =>
            milestone({ id, at, match: "EXACT", maxTimes: null, actions: [] });
        const passed = milestone({
            id: "passed",
            at: 5,
            actions: [grant({ type: "OWNING_ACTOR" })],
        });
        const { exec, get, env } = setup([
            item({ progress: { target: 20, min: 0, max: 20 } }),
        ]);
        await exec(adjust(10), gmUser);
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: {
                    milestones: [exact("start", 0), exact("half", 5), passed],
                },
            },
            gmUser,
        );
        expect(get().history.map((e) => e.kind)).toEqual(["ADJUST"]);
        expect(granted(env.calls)).toEqual([]);

        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: {
                    progress: { target: 8, min: 0, max: 8 },
                    milestones: [
                        exact("start", 0),
                        exact("half", 4),
                        passed,
                        exact("cap", 8),
                    ],
                },
            },
            gmUser,
        );
        expect(get().history.findLast((e) => e.kind === "SET")).toMatchObject({
            reason: "BOUNDS",
            before: 10,
            value: 8,
        });
        expect(deriveState(get()).value).toBe(8);
        expect(deriveState(get()).milestoneFires).toEqual({ cap: 1 });
        // It waits for progress to cross it.
        await exec(adjust(-6), gmUser);
        await exec(adjust(4), gmUser);
        expect(deriveState(get()).milestoneFires).toMatchObject({ passed: 1 });
        expect(granted(env.calls)).toEqual([ALICE]);
    });

    it("records no SET when the value shown doesn't change", async () => {
        // Progress folded outside the bounds (older data).
        const legacy = {
            id: "L1",
            seq: 0,
            timestamp: 1,
            contributor: gm,
            dismissed: false,
            note: null,
            kind: "LEGACY" as const,
            actionName: "Old",
            methodId: null,
            progress: { requested: 12, applied: 12, before: 0, after: 12 },
        };
        const { exec, get } = setup([item({ history: [legacy] })]);
        expect(deriveState(get())).toMatchObject({ value: 10, rawValue: 12 });
        await exec(
            {
                type: "UPDATE_ITEM",
                store: aliceStore,
                itemId: "item1",
                changes: { progress: { target: 10, min: -5, max: 10 } },
            },
            gmUser,
        );
        expect(get().history.map((e) => e.kind)).toEqual(["LEGACY"]);
        expect(deriveState(get()).value).toBe(10);
    });
});

describe("reverting a change that adjusted another item several times", () => {
    const adjustB = (id: string, at: number, target: string) =>
        milestone({
            id,
            at,
            match: "EVERY",
            maxTimes: null,
            actions: [
                {
                    id: "adj",
                    kind: "ADJUST_PROGRESS",
                    ref: { kind: "ITEM", id: target },
                    delta: 1,
                },
            ],
        });
    const open = { target: null, min: 0, max: null };
    const values = (get: (id: string) => TrackedItemData, ids: string[]) =>
        ids.map((id) => deriveState(get(id)).value);

    it("reverts each write, newest first", async () => {
        const { exec, get } = setup([
            item({
                id: "A",
                progress: open,
                milestones: [adjustB("b", 5, "B")],
            }),
            item({ id: "B", progress: open }),
        ]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "A", delta: 10 },
            gmUser,
        );
        expect(values(get, ["A", "B"])).toEqual([10, 2]);
        const result = await exec(
            { type: "REVERT_LATEST", store: aliceStore, itemId: "A" },
            gmUser,
        );
        expect(result.ok).toBe(true);
        expect(values(get, ["A", "B"])).toEqual([0, 0]);
        expect(
            get("B").history.filter((e) => e.kind === "REVERT"),
        ).toHaveLength(2);
    });

    it("also when those writes adjusted a third item in turn", async () => {
        const { exec, get } = setup([
            item({
                id: "A",
                progress: open,
                milestones: [adjustB("b", 5, "B")],
            }),
            item({
                id: "B",
                progress: open,
                milestones: [adjustB("c", 1, "C")],
            }),
            item({ id: "C", progress: open }),
        ]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "A", delta: 10 },
            gmUser,
        );
        expect(values(get, ["A", "B", "C"])).toEqual([10, 2, 2]);
        const result = await exec(
            { type: "REVERT_LATEST", store: aliceStore, itemId: "A" },
            gmUser,
        );
        expect(result.ok).toBe(true);
        expect(values(get, ["A", "B", "C"])).toEqual([0, 0, 0]);
    });

    it("still blocks when another change came in on the item since", async () => {
        const { exec, get } = setup([
            item({
                id: "A",
                progress: open,
                milestones: [adjustB("b", 5, "B")],
            }),
            item({ id: "B", progress: open }),
        ]);
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "A", delta: 10 },
            gmUser,
        );
        await exec(
            { type: "ADJUST", store: aliceStore, itemId: "B", delta: 1 },
            gmUser,
        );
        const result = await exec(
            { type: "REVERT_LATEST", store: aliceStore, itemId: "A" },
            gmUser,
        );
        expect(result).toMatchObject({
            ok: false,
            error: { code: "BLOCKED" },
        });
        expect(values(get, ["A", "B"])).toEqual([10, 3]);
    });
});
