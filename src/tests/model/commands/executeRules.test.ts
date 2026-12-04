/**
 * Game-rule behaviour of executed commands: repeating milestones, who
 * receives milestone actions, reverting chained adjustments and bounds.
 */
import { describe, expect, it } from "vite-plus/test";
import { deriveState } from "../../../model/rules/derive";
import { item, milestone, skillMethod } from "../../helpers/fixtures";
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
            value: 10,
            before: 10,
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
});
