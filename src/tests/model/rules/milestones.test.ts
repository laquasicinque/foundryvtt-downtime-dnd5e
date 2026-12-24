import { describe, expect, it } from "vite-plus/test";
import { t } from "../../helpers/i18n";
import {
    actionProblems,
    catchUpOnEdit,
    detectFirings,
    detectMilestones,
    hitsMilestone,
    milestoneProblems,
    repeatFloor,
    repeatProgress,
    waitingOnEdit,
} from "../../../model/rules/milestones";
import { computeDelta } from "../../../model/rules/progress";
import { item, milestone } from "../../helpers/fixtures";
import type { MilestoneAction, MilestoneData } from "../../../types/data";

describe("CROSS milestones", () => {
    const ms = milestone({ at: 10 });

    it("fires when moving from below to at/above", () => {
        expect(hitsMilestone(ms, 8, 10)).toBe(true);
        expect(hitsMilestone(ms, 8, 12)).toBe(true);
    });

    it("does not fire when already at/above, or moving down (v1)", () => {
        expect(hitsMilestone(ms, 10, 12)).toBe(false);
        expect(hitsMilestone(ms, 12, 8)).toBe(false);
        expect(hitsMilestone(ms, 4, 9)).toBe(false);
    });
});

describe("EXACT milestones", () => {
    const ms = milestone({ at: 10, match: "EXACT", maxTimes: null });

    it("checks after clamping: 8 + 4 clamped to 10 fires", () => {
        const { before, after } = computeDelta(8, 4, {
            target: 10,
            min: 0,
            max: 10,
        });
        expect(hitsMilestone(ms, before, after)).toBe(true);
    });

    it("does not fire when overshooting without a clamp", () => {
        const { before, after } = computeDelta(8, 4, {
            target: 10,
            min: 0,
            max: null,
        });
        expect(hitsMilestone(ms, before, after)).toBe(false);
    });

    it("fires from either direction", () => {
        expect(hitsMilestone(ms, 12, 10)).toBe(true);
    });

    it("does not re-fire while staying on the value", () => {
        expect(hitsMilestone(ms, 10, 10)).toBe(false);
    });
});

describe("detectMilestones", () => {
    const once = milestone({ id: "once", at: 5, maxTimes: 1 });
    const twice = milestone({ id: "twice", at: 5, maxTimes: 2 });
    const always = milestone({ id: "always", at: 5, maxTimes: null });
    const far = milestone({ id: "far", at: 50 });

    it("respects maxTimes using derived fire counts", () => {
        const fired = detectMilestones([once, twice, always, far], 0, 6, {
            once: 1,
            twice: 1,
            always: 7,
        });
        expect(fired.map((m) => m.id)).toEqual(["twice", "always"]);
    });

    it("fires several milestones crossed in one change, in definition order", () => {
        const fired = detectMilestones([far, once], 0, 60, {});
        expect(fired.map((m) => m.id)).toEqual(["far", "once"]);
    });
});

describe("EVERY (repeating) milestones", () => {
    const every8 = milestone({
        id: "batch",
        at: 8,
        match: "EVERY",
        maxTimes: null,
    });

    it("fires once per multiple passed, including several in one change", () => {
        expect(detectMilestones([every8], 0, 7, {})).toHaveLength(0);
        expect(detectMilestones([every8], 7, 8, {})).toHaveLength(1);
        expect(detectMilestones([every8], 8, 15, {})).toHaveLength(0);
        expect(detectMilestones([every8], 5, 25, {})).toHaveLength(3);
    });

    it("only counts positive multiples and only going up", () => {
        expect(detectMilestones([every8], -9, 3, {})).toHaveLength(0);
        expect(detectMilestones([every8], 20, 10, {})).toHaveLength(0);
    });

    it("doesn't fire again for a batch already reached (peak)", () => {
        // Reached 8, corrected down to 7, back up: only batches above the peak pay.
        expect(detectMilestones([every8], 7, 8, { batch: 1 }, 8)).toHaveLength(
            0,
        );
        expect(detectMilestones([every8], 7, 16, { batch: 1 }, 8)).toHaveLength(
            1,
        );
        expect(
            detectMilestones([every8], 7, 24, { batch: 1 }, 15),
        ).toHaveLength(2);
    });

    it("pays from the peak, not the fire count (after a reset or a new step size)", () => {
        // Fired twice, then SET back to 0: the peak is 0 again.
        expect(detectMilestones([every8], 0, 8, { batch: 2 }, 0)).toHaveLength(
            1,
        );
        // Fired twice at step 8, step changed to 16 at progress 16.
        const every16 = { ...every8, at: 16 };
        expect(
            detectMilestones([every16], 16, 32, { batch: 2 }, 16),
        ).toHaveLength(1);
    });

    it("ignores the peak for CROSS and EXACT", () => {
        const cross = milestone({ id: "c", at: 8, maxTimes: null });
        const exact = milestone({
            id: "e",
            at: 8,
            match: "EXACT",
            maxTimes: null,
        });
        expect(
            detectMilestones([cross, exact], 7, 8, {}, 10).map((m) => m.id),
        ).toEqual(["c", "e"]);
    });

    it("respects maxTimes across firings", () => {
        const capped = { ...every8, maxTimes: 3 };
        expect(detectMilestones([capped], 0, 40, { batch: 1 })).toHaveLength(2);
        expect(detectMilestones([capped], 0, 40, { batch: 3 })).toHaveLength(0);
    });

    it("says which batch each firing pays for", () => {
        const batches = (...args: Parameters<typeof detectFirings>) =>
            detectFirings(...args).map((f) => f.batchAt);
        expect(batches([every8], 5, 25, {})).toEqual([8, 16, 24]);
        expect(batches([every8], 7, 24, {}, 15)).toEqual([16, 24]);
        expect(batches([{ ...every8, maxTimes: 2 }], 0, 40, {})).toEqual([
            8, 16,
        ]);
        const cross = milestone({ id: "c", at: 8 });
        expect(batches([cross], 0, 8, {})).toEqual([null]);
    });

    it("counts from a batch a kept firing paid for, for that milestone only", () => {
        const other = { ...every8, id: "other" };
        const fired = detectMilestones([every8, other], 0, 8, {}, 0, {
            batch: 8,
        });
        expect(fired.map((m) => m.id)).toEqual(["other"]);
        expect(repeatFloor(0, { batch: 8 }, "batch")).toBe(8);
        expect(repeatFloor(12, { batch: 8 }, "batch")).toBe(12);
        expect(repeatFloor(3, {}, "batch")).toBe(3);
    });

    it("reports progress through the current batch", () => {
        expect(repeatProgress(29, 8)).toEqual({
            inBatch: 5,
            size: 8,
            batches: 3,
        });
        expect(repeatProgress(0, 8)).toEqual({
            inBatch: 0,
            size: 8,
            batches: 0,
        });
    });

    it("counts batches from the peak, so a dip shows how far back it is", () => {
        expect(repeatProgress(7, 8, 8)).toEqual({
            inBatch: -1,
            size: 8,
            batches: 1,
        });
        expect(repeatProgress(10, 8, 8)).toEqual({
            inBatch: 2,
            size: 8,
            batches: 1,
        });
    });
});

describe("milestone and action problems", () => {
    const ctx = {
        store: { kind: "WORLD" } as const,
        progress: { target: 10, min: 0, max: 10 },
        items: [item({ id: "other" })],
        t,
    };

    it("flags unreachable and invalid milestones", () => {
        const p = (patch: Partial<MilestoneData>) =>
            milestoneProblems(milestone(patch), ctx).map((x) => x.blocking);
        expect(p({ at: 10 })).toEqual([]);
        expect(p({ at: 12 })).toEqual([false]);
        expect(p({ at: 0, match: "CROSS" })).toEqual([false]);
        expect(p({ at: 0, match: "EVERY" })).toEqual([true]);
    });

    it("says a CROSS milestone at or below the minimum doesn't fire, unless it completes the item on save", () => {
        const message = (patch: Partial<MilestoneData>) =>
            milestoneProblems(milestone({ at: 0, ...patch }), ctx)[0]!.message;
        expect(message({ actions: [] })).toMatch(/doesn't fire/);
        expect(message({})).toMatch(/fires as soon as you save/);
    });

    it("blocks incomplete actions and impossible recipients", () => {
        const a = (action: MilestoneAction) =>
            actionProblems(action, ctx).map((x) => [x.blocking, x.message]);
        expect(
            a({
                id: "g",
                kind: "GRANT_ITEM",
                sourceUuid: "",
                quantity: 1,
                recipient: { type: "OWNING_ACTOR" },
            }).map(([b]) => b),
        ).toEqual([true, true]);
        expect(
            a({
                id: "g",
                kind: "APPLY_EFFECT",
                sourceUuid: "x",
                recipient: { type: "ACTOR", actorUuids: [], selection: "AUTO" },
            }).map(([b]) => b),
        ).toEqual([true]);
        expect(
            a({ id: "m", kind: "MACRO", macroUuid: "x", undoMacroUuid: null }),
        ).toEqual([[false, expect.stringMatching(/undo macro/)]]);
        expect(
            a({
                id: "j",
                kind: "ADJUST_PROGRESS",
                ref: { kind: "ITEM", id: "missing" },
                delta: 0,
            }).map(([b]) => b),
        ).toEqual([false, false]);
        expect(
            a({
                id: "j",
                kind: "ADJUST_PROGRESS",
                ref: { kind: "ITEM", id: "other" },
                delta: 2,
            }),
        ).toEqual([]);
    });
});

describe("milestones a GM's edit moves or adds at or below progress", () => {
    const done = milestone({ id: "done", at: 10 });
    const reward = milestone({ id: "reward", at: 4, actions: [] });
    const previous = [done, reward];

    it("catches up only completion milestones that haven't fired, on items not complete", () => {
        const edited = [
            { ...done, at: 5 },
            { ...reward, at: 3 },
            milestone({ id: "new", at: 2, actions: [] }),
        ];
        expect(
            catchUpOnEdit(previous, edited, 6, {}, false).map((m) => m.id),
        ).toEqual(["done"]);
        expect(catchUpOnEdit(previous, edited, 6, {}, true)).toEqual([]);
        expect(catchUpOnEdit(previous, edited, 6, { done: 1 }, false)).toEqual(
            [],
        );
        expect(catchUpOnEdit(previous, edited, 4, {}, false)).toEqual([]);
        // Not moved: nothing to catch up.
        expect(catchUpOnEdit(previous, previous, 12, {}, false)).toEqual([]);
    });

    it("lists the other CROSS milestones there that can still fire as waiting", () => {
        const edited = [
            { ...done, at: 5 },
            { ...reward, at: 3 },
            milestone({ id: "new", at: 2, actions: [] }),
            milestone({ id: "used", at: 1, actions: [] }),
            milestone({ id: "exact", at: 1, match: "EXACT", actions: [] }),
        ];
        const caughtUp = catchUpOnEdit(previous, edited, 6, {}, false);
        expect(
            waitingOnEdit(previous, edited, 6, 6, { used: 1 }, caughtUp).map(
                (m) => m.id,
            ),
        ).toEqual(["reward", "new"]);
        // On a complete item the completion milestone waits too.
        expect(
            waitingOnEdit(previous, edited, 6, 6, {}, []).map((m) => m.id),
        ).toContain("done");
        // A raised minimum jumps progress over those above where it was: they fire.
        expect(
            waitingOnEdit(previous, edited, 2, 6, {}, caughtUp).map(
                (m) => m.id,
            ),
        ).toEqual(["new", "used"]);
    });
});
