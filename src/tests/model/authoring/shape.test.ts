import { describe, expect, it } from "vite-plus/test";
import { t } from "../../helpers/i18n";
import { counterIds } from "../../helpers/fixtures";
import {
    createFromPreset,
    defaultResultTable,
    syncCompletionMilestones,
} from "../../../model/authoring/editing";
import {
    batchSize,
    completionMilestones,
    isShapeMilestone,
    itemShape,
    locksWhenDone,
    simpleSuccessAmount,
    withBatchSize,
    withLockWhenDone,
    withShape,
    withSimpleSuccessAmount,
} from "../../../model/authoring/shape";
import type { MilestoneData, TrackedItemData } from "../../../types/data";

const make = (preset: "goal" | "goal-lock" | "open-ended" | "repeating") =>
    createFromPreset(preset, { name: "Thing", target: 10 }, counterIds(), t);

const reward = (at: number): MilestoneData => ({
    id: "reward",
    label: "Halfway",
    at,
    match: "CROSS",
    maxTimes: 1,
    revertWithCause: true,
    actions: [
        { id: "r1", kind: "ANNOUNCE", message: "Halfway!", audience: "GM" },
    ],
});

describe("itemShape", () => {
    it("reads each preset's shape", () => {
        expect(itemShape(make("goal"))).toBe("goal");
        expect(itemShape(make("goal-lock"))).toBe("goal");
        expect(itemShape(make("open-ended"))).toBe("count");
        expect(itemShape(make("repeating"))).toBe("repeating");
    });

    it("calls an item with a target a goal even with an 'every N' milestone", () => {
        const goal = make("goal");
        const everyMilestone = make("repeating").milestones[0]!;
        expect(
            itemShape({
                ...goal,
                milestones: [...goal.milestones, everyMilestone],
            }),
        ).toBe("goal");
    });
});

describe("batchSize", () => {
    it("is the first 'every N' milestone's N", () => {
        expect(batchSize(make("repeating"))).toBe(10);
        expect(batchSize(make("goal"))).toBeNull();
    });

    it("withBatchSize moves that milestone only", () => {
        const item = make("repeating");
        const sized = withBatchSize(item, 4);
        expect(batchSize(sized)).toBe(4);
        expect(sized.milestones[0]!.id).toBe(item.milestones[0]!.id);
        expect(withBatchSize(item, 0)).toBe(item);
        expect(withBatchSize(make("goal"), 4)).toEqual(make("goal"));
    });
});

describe("completionMilestones", () => {
    it("finds the milestones completing the item at its target", () => {
        const goal = make("goal");
        expect(completionMilestones(goal)).toEqual(goal.milestones);
        expect(completionMilestones(make("open-ended"))).toEqual([]);
    });

    it("ignores milestones elsewhere or that don't complete", () => {
        const goal = make("goal");
        const item = {
            ...goal,
            milestones: [...goal.milestones, reward(10), reward(5)],
        };
        expect(completionMilestones(item).map((m) => m.id)).toEqual([
            goal.milestones[0]!.id,
        ]);
    });
});

describe("isShapeMilestone", () => {
    it("is the shape's own milestone with nothing added", () => {
        const goal = make("goal");
        expect(isShapeMilestone(goal, goal.milestones[0]!)).toBe(true);
        const repeating = make("repeating");
        expect(isShapeMilestone(repeating, repeating.milestones[0]!)).toBe(
            true,
        );
    });

    it("isn't once the GM adds something to it", () => {
        const goal = make("goal");
        const added = {
            ...goal.milestones[0]!,
            actions: [
                ...goal.milestones[0]!.actions,
                {
                    id: "x",
                    kind: "ADJUST_PROGRESS" as const,
                    ref: { kind: "SELF" as const },
                    delta: 1,
                },
            ],
        };
        expect(isShapeMilestone({ ...goal, milestones: [added] }, added)).toBe(
            false,
        );
        expect(isShapeMilestone(goal, reward(10))).toBe(false);
    });
});

describe("withShape", () => {
    it("leaves an item already that shape alone", () => {
        const goal = make("goal");
        expect(withShape(goal, "goal", 3, counterIds("n"), t)).toBe(goal);
    });

    it("turns a goal into a count: no target, its completion and maximum go", () => {
        const goal = make("goal");
        const count = withShape(goal, "count", 10, counterIds("n"), t);
        expect(itemShape(count)).toBe("count");
        expect(count.progress).toEqual({ target: null, min: 0, max: null });
        expect(count.milestones).toEqual([]);
        expect(count.methods).toEqual(goal.methods);
        expect(count.preset).toBe("open-ended");
    });

    it("keeps milestones the GM set up, and a completion milestone with more in it", () => {
        const goal = make("goal");
        const announced = {
            ...goal.milestones[0]!,
            actions: goal.milestones[0]!.actions.map((a) =>
                a.kind === "ANNOUNCE" ? { ...a, message: "Done!" } : a,
            ),
        };
        const item = { ...goal, milestones: [announced, reward(5)] };
        const count = withShape(item, "count", 10, counterIds("n"), t);
        expect(count.milestones).toEqual([announced, reward(5)]);
    });

    it("keeps a maximum that wasn't the target", () => {
        const goal = make("goal");
        const item = { ...goal, progress: { target: 10, min: -5, max: 20 } };
        expect(
            withShape(item, "count", 10, counterIds("n"), t).progress,
        ).toEqual({ target: null, min: -5, max: 20 });
    });

    it("turns a count into a goal completing at the amount", () => {
        const count = make("open-ended");
        const goal = withShape(count, "goal", 6, counterIds("n"), t);
        expect(itemShape(goal)).toBe("goal");
        expect(goal.progress).toEqual({ target: 6, min: 0, max: 6 });
        expect(completionMilestones(goal)).toHaveLength(1);
        expect(locksWhenDone(goal)).toBe(false);
        expect(goal.methods).toEqual(count.methods);
        expect(goal.preset).toBe("goal");
    });

    it("doesn't add a second completion milestone", () => {
        const count = {
            ...make("open-ended"),
            milestones: [
                {
                    ...reward(6),
                    actions: [
                        { id: "c", kind: "COMPLETE" as const },
                        ...reward(6).actions,
                    ],
                },
            ],
        };
        const goal = withShape(count, "goal", 6, counterIds("n"), t);
        expect(goal.milestones).toEqual(count.milestones);
    });

    it("raises a maximum below the new target", () => {
        const count = {
            ...make("open-ended"),
            progress: { target: null, min: null, max: 4 },
        };
        expect(
            withShape(count, "goal", 6, counterIds("n"), t).progress,
        ).toEqual({ target: 6, min: null, max: 6 });
    });

    it("turns a goal into a repeating item with a batch every amount", () => {
        const goal = make("goal-lock");
        const repeating = withShape(goal, "repeating", 4, counterIds("n"), t);
        expect(itemShape(repeating)).toBe("repeating");
        expect(batchSize(repeating)).toBe(4);
        expect(repeating.milestones).toHaveLength(1);
        expect(repeating.milestones[0]!.label).toBe("Batch complete");
        expect(repeating.progress.target).toBeNull();
    });

    it("turns a repeating item into a goal, dropping its plain batch milestone", () => {
        const repeating = make("repeating");
        const goal = withShape(repeating, "goal", 10, counterIds("n"), t);
        expect(goal.milestones.some((m) => m.match === "EVERY")).toBe(false);
        expect(completionMilestones(goal)).toHaveLength(1);
        expect(goal.methods).toEqual(repeating.methods);
    });

    it("keeps an 'every N' milestone the GM added rewards to", () => {
        const repeating = make("repeating");
        const rewarding = {
            ...repeating.milestones[0]!,
            actions: [
                ...repeating.milestones[0]!.actions,
                {
                    id: "g",
                    kind: "GRANT_ITEM" as const,
                    sourceUuid: "Item.arrows",
                    quantity: 20,
                    recipient: { type: "TRIGGERING_ACTOR" as const },
                },
            ],
        };
        const count = withShape(
            { ...repeating, milestones: [rewarding] },
            "count",
            10,
            counterIds("n"),
            t,
        );
        expect(count.milestones).toEqual([rewarding]);
        // Still has an "every N", so it reads as repeating.
        expect(itemShape(count)).toBe("repeating");
    });

    it("rounds the amount and keeps it at least 1", () => {
        const count = make("open-ended");
        expect(
            withShape(count, "goal", 0, counterIds("n"), t).progress.target,
        ).toBe(1);
        expect(
            withShape(count, "goal", 2.6, counterIds("n"), t).progress.target,
        ).toBe(3);
    });

    it("gives a goal milestones that follow a later target change", () => {
        const goal = withShape(
            make("open-ended"),
            "goal",
            5,
            counterIds("n"),
            t,
        );
        const raised = syncCompletionMilestones(
            { ...goal, progress: { ...goal.progress, target: 8 } },
            5,
        );
        expect(completionMilestones(raised)).toHaveLength(1);
        expect(raised.progress.max).toBe(8);
    });
});

describe("lock when done", () => {
    it("reads whether reaching the target locks", () => {
        expect(locksWhenDone(make("goal"))).toBe(false);
        expect(locksWhenDone(make("goal-lock"))).toBe(true);
        expect(locksWhenDone(make("open-ended"))).toBe(false);
    });

    it("adds a lock right after 'mark complete'", () => {
        const locked = withLockWhenDone(make("goal"), true, counterIds("n"));
        expect(locksWhenDone(locked)).toBe(true);
        expect(locked.milestones[0]!.actions.map((a) => a.kind)).toEqual([
            "COMPLETE",
            "LOCK",
            "ANNOUNCE",
        ]);
    });

    it("takes the lock away", () => {
        const unlocked = withLockWhenDone(
            make("goal-lock"),
            false,
            counterIds("n"),
        );
        expect(locksWhenDone(unlocked)).toBe(false);
        expect(unlocked.milestones[0]!.actions.map((a) => a.kind)).toEqual([
            "COMPLETE",
            "ANNOUNCE",
        ]);
    });

    it("leaves an item as it is when nothing changes", () => {
        const goal = make("goal");
        expect(withLockWhenDone(goal, false, counterIds("n"))).toEqual(goal);
    });

    it("adds a completing, locking milestone to a goal without one", () => {
        const goal: TrackedItemData = { ...make("goal"), milestones: [] };
        const locked = withLockWhenDone(goal, true, counterIds("n"));
        expect(completionMilestones(locked)).toHaveLength(1);
        expect(locksWhenDone(locked)).toBe(true);
        expect(withLockWhenDone(goal, false, counterIds("n"))).toBe(goal);
    });

    it("does nothing to an item without a target", () => {
        const count = make("open-ended");
        expect(withLockWhenDone(count, true, counterIds("n"))).toBe(count);
    });
});

describe("simple success amount", () => {
    it("reads the plain table's success amount", () => {
        expect(
            simpleSuccessAmount(defaultResultTable(true, counterIds())),
        ).toBe(1);
    });

    it("is null for the no-DC tables", () => {
        expect(
            simpleSuccessAmount(defaultResultTable(false, counterIds())),
        ).toBeNull();
        expect(
            simpleSuccessAmount(defaultResultTable(false, counterIds(), true)),
        ).toBeNull();
    });

    it("is null once the table is customised", () => {
        const table = defaultResultTable(true, counterIds());
        const labelled = {
            bands: [{ ...table.bands[0]!, label: "Pass" }, table.bands[1]!],
        };
        const formula = {
            bands: [
                {
                    ...table.bands[0]!,
                    effect: {
                        delta: { kind: "FORMULA" as const, formula: "1d4" },
                    },
                },
                table.bands[1]!,
            ],
        };
        const consolation = {
            bands: [
                table.bands[0]!,
                {
                    ...table.bands[1]!,
                    effect: { delta: { kind: "STATIC" as const, value: 1 } },
                },
            ],
        };
        const crit = {
            bands: [
                {
                    ...table.bands[0]!,
                    when: [
                        {
                            on: "NATURAL" as const,
                            op: "eq" as const,
                            value: 20,
                        },
                    ],
                },
                ...table.bands,
            ],
        };
        for (const custom of [labelled, formula, consolation, crit])
            expect(simpleSuccessAmount(custom)).toBeNull();
    });

    it("sets the amount on the plain table, keeping band ids", () => {
        const table = defaultResultTable(true, counterIds());
        const three = withSimpleSuccessAmount(table, 3);
        expect(simpleSuccessAmount(three)).toBe(3);
        expect(three.bands.map((b) => b.id)).toEqual(
            table.bands.map((b) => b.id),
        );
    });

    it("leaves other tables alone", () => {
        const table = defaultResultTable(false, counterIds());
        expect(withSimpleSuccessAmount(table, 3)).toBe(table);
        const plain = defaultResultTable(true, counterIds());
        expect(withSimpleSuccessAmount(plain, Number.NaN)).toBe(plain);
    });
});
