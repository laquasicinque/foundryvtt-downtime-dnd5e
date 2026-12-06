import { describe, expect, it } from "vite-plus/test";
import {
    deriveState,
    effectiveEvents,
    nextSeq,
} from "../../../model/rules/derive";
import { alice, gm, item } from "../../helpers/fixtures";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";
import type { HistoryEventData } from "../../../types/data";

describe("deriveState", () => {
    it("starts at zero with no history", () => {
        const state = deriveState(item());
        expect(state).toMatchObject({
            value: 0,
            percent: 0,
            completed: false,
            locked: false,
        });
    });

    it("folds an edit's SET as a clamp into its bounds, so a change before it can be reverted past it", () => {
        const progress = { target: 10, min: 0, max: 20 };
        // 6, then 15, clamped to 10 by an edit that lowered the maximum.
        const builder = () =>
            new HistoryBuilder(progress)
                .method("e1", 6)
                .method("e2", 9)
                .set("e3", 10);
        const asEdit = (
            history: HistoryEventData[],
            bounds?: { min: number | null; max: number | null },
        ) =>
            history.map((e) =>
                e.kind === "SET"
                    ? {
                          ...e,
                          reason: "BOUNDS" as const,
                          ...(bounds && { bounds }),
                      }
                    : e,
            );
        const state = (history: HistoryEventData[]) =>
            deriveState(item({ history, progress }));

        const edited = asEdit(builder().events, { min: 0, max: 10 });
        expect(state(edited)).toMatchObject({ value: 10, rawValue: 10 });
        const reverted = asEdit(builder().revert("r1", "e2").events, {
            min: 0,
            max: 10,
        });
        expect(state(reverted)).toMatchObject({
            value: 6,
            rawValue: 6,
            peak: 6,
        });
        // Older data without bounds: the SET's value.
        expect(state(asEdit(builder().revert("r1", "e2").events)).value).toBe(
            10,
        );
    });

    it("folds applied deltas and SET values in seq order", () => {
        const history = new HistoryBuilder()
            .method("e1", 3)
            .adjust("e2", 2)
            .set("e3", 1)
            .method("e4", 4).events;
        const state = deriveState(item({ history }));
        expect(state.value).toBe(5);
        expect(state.percent).toBe(50);
    });

    it("uses applied (post-clamp) deltas, not requested", () => {
        const history = new HistoryBuilder()
            .method("e1", 8)
            .method("e2", 8).events;
        expect(deriveState(item({ history })).value).toBe(10);
    });

    it("clamps for display when bounds shrink later, keeping rawValue", () => {
        const history = new HistoryBuilder({
            target: null,
            min: null,
            max: null,
        }).method("e1", 15).events;
        const state = deriveState(
            item({ history, progress: { target: 10, min: 0, max: 10 } }),
        );
        expect(state.rawValue).toBe(15);
        expect(state.value).toBe(10);
    });

    it("supports negative progress when unbounded below", () => {
        const history = new HistoryBuilder({
            target: 10,
            min: -10,
            max: 10,
        }).method("e1", -4).events;
        const state = deriveState(
            item({ history, progress: { target: 10, min: -10, max: 10 } }),
        );
        expect(state.value).toBe(-4);
        expect(state.percent).toBe(-40);
    });

    it("is open-ended (no percent) without a target", () => {
        const history = new HistoryBuilder({
            target: null,
            min: 0,
            max: null,
        }).method("e1", 42).events;
        const state = deriveState(
            item({ history, progress: { target: null, min: 0, max: null } }),
        );
        expect(state.value).toBe(42);
        expect(state.percent).toBeNull();
    });

    it("completes and locks via milestone actions", () => {
        const history = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1", [
                { actionId: "a1", kind: "COMPLETE" },
                { actionId: "a2", kind: "LOCK" },
            ]).events;
        const state = deriveState(item({ history }));
        expect(state).toMatchObject({
            completed: true,
            everCompleted: true,
            locked: true,
        });
        expect(state.completedAt).toBe(history[1]!.timestamp);
        expect(state.milestoneFires).toEqual({ ms1: 1 });
    });

    it("holds pending actions until approved, and applies on approval", () => {
        const builder = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1", [
                {
                    actionId: "a1",
                    kind: "COMPLETE",
                    status: "PENDING_APPROVAL",
                },
            ]);
        const pending = deriveState(item({ history: builder.events }));
        expect(pending.completed).toBe(false);
        expect(pending.pendingApprovals).toEqual([
            { milestoneEventId: "ms-e1", actionId: "a1", kind: "COMPLETE" },
        ]);

        builder.approval("ap1", "ms-e1", "a1", true);
        const approved = deriveState(item({ history: builder.events }));
        expect(approved.completed).toBe(true);
        expect(approved.pendingApprovals).toEqual([]);
    });

    it("does not apply rejected actions", () => {
        const history = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1", [
                {
                    actionId: "a1",
                    kind: "COMPLETE",
                    status: "PENDING_APPROVAL",
                },
            ])
            .approval("ap1", "ms-e1", "a1", false).events;
        const state = deriveState(item({ history }));
        expect(state.completed).toBe(false);
        expect(state.pendingApprovals).toEqual([]);
    });

    it("lets STATE events override lock/completion", () => {
        const history = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1", [{ actionId: "a2", kind: "LOCK" }])
            .state("s1", { locked: false, completed: true }).events;
        const state = deriveState(item({ history }));
        expect(state.locked).toBe(false);
        expect(state.completed).toBe(true);
        expect(state.everCompleted).toBe(true);
    });

    it("keeps everCompleted after completion is undone by STATE", () => {
        const history = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1")
            .state("s1", { completed: false }).events;
        const state = deriveState(item({ history }));
        expect(state.completed).toBe(false);
        expect(state.everCompleted).toBe(true);
        expect(state.completedAt).toBeNull();
    });
});

describe("peak", () => {
    const open = { target: null, min: null, max: null };

    it("is the highest value reached; nudging down doesn't lower it", () => {
        const history = new HistoryBuilder(open)
            .method("e1", 8)
            .adjust("e2", -3)
            .method("e3", 1).events;
        expect(deriveState(item({ history, progress: open }))).toMatchObject({
            value: 6,
            peak: 8,
        });
    });

    it("restarts from a SET that lowers progress, not from one that raises it", () => {
        const lowered = new HistoryBuilder(open)
            .method("e1", 16)
            .set("e2", 2)
            .method("e3", 3).events;
        expect(
            deriveState(item({ history: lowered, progress: open })).peak,
        ).toBe(5);
        const raised = new HistoryBuilder(open)
            .method("e1", 16)
            .adjust("e2", -10)
            .set("e3", 12).events;
        expect(
            deriveState(item({ history: raised, progress: open })).peak,
        ).toBe(16);
    });

    it("drops reverted events", () => {
        const history = new HistoryBuilder(open)
            .method("e1", 4)
            .method("e2", 8)
            .revert("r1", "e2", []).events;
        expect(deriveState(item({ history, progress: open })).peak).toBe(4);
    });

    it("doesn't restart for an owner's SET, or a clamp into changed bounds", () => {
        const byOwner = new HistoryBuilder(open)
            .method("e1", 16)
            .set("e2", 2, alice).events;
        expect(
            deriveState(item({ history: byOwner, progress: open })).peak,
        ).toBe(16);
        const clamped = new HistoryBuilder(open)
            .method("e1", 16)
            .set("e2", 8)
            .events.map((e) =>
                e.kind === "SET" ? { ...e, reason: "BOUNDS" as const } : e,
            );
        expect(
            deriveState(item({ history: clamped, progress: open })).peak,
        ).toBe(16);
    });
});

describe("paidThrough", () => {
    const open = { target: null, min: null, max: null };
    const firing = (history: HistoryEventData[], batchAt: number) =>
        history.map((e) => (e.kind === "MILESTONE" ? { ...e, batchAt } : e));

    it("keeps a batch paid while its firing stands, even with the cause reverted", () => {
        const history = firing(
            new HistoryBuilder(open)
                .method("e1", 8)
                .milestone("ms-e1", "batch", "e1", [])
                .revert("r1", "e1", []).events,
            8,
        );
        expect(deriveState(item({ history, progress: open }))).toMatchObject({
            value: 0,
            peak: 0,
            paidThrough: { batch: 8 },
        });
    });

    it("drops a firing reverted with its cause, and restarts with the count", () => {
        const reverted = firing(
            new HistoryBuilder(open)
                .method("e1", 8)
                .milestone("ms-e1", "batch", "e1", [])
                .revert("r1", "e1", ["ms-e1"]).events,
            8,
        );
        expect(
            deriveState(item({ history: reverted, progress: open }))
                .paidThrough,
        ).toEqual({});
        const reset = firing(
            new HistoryBuilder(open)
                .method("e1", 8)
                .milestone("ms-e1", "batch", "e1", [])
                .set("e2", 0).events,
            8,
        );
        expect(
            deriveState(item({ history: reset, progress: open })).paidThrough,
        ).toEqual({});
    });
});

describe("changes made outside the current bounds", () => {
    const base = (id: string, seq: number) => ({
        id,
        seq,
        timestamp: null,
        contributor: gm,
        dismissed: false,
        note: null,
    });

    it("land where the event says (worked out from the value shown)", () => {
        // 15, clamped to a new maximum of 10, the clamp reverted: 15 shows as 10.
        const history: HistoryEventData[] = [
            ...new HistoryBuilder({ target: null, min: 0, max: null })
                .method("e1", 15)
                .set("s1", 10)
                .revert("r1", "s1").events,
            {
                ...base("e2", 3),
                kind: "ADJUST",
                progress: { requested: -3, applied: -3, before: 10, after: 7 },
            },
        ];
        const progress = { target: 10, min: 0, max: 10 };
        const before = deriveState(
            item({ history: history.slice(0, 3), progress }),
        );
        expect(before).toMatchObject({ value: 10, rawValue: 15 });
        expect(deriveState(item({ history, progress }))).toMatchObject({
            value: 7,
            rawValue: 7,
        });
    });

    it("still adds up LEGACY (v1) entries, whose snapshots may not chain", () => {
        const legacy = (id: string, seq: number, applied: number) => ({
            ...base(id, seq),
            kind: "LEGACY" as const,
            actionName: "",
            methodId: null,
            progress: {
                requested: applied,
                applied,
                before: 0,
                after: applied,
            },
        });
        const history: HistoryEventData[] = [
            legacy("l1", 0, 3),
            legacy("l2", 1, 4),
        ];
        expect(deriveState(item({ history })).value).toBe(7);
    });

    it("adds up changes read from data without `after` (relative), and lands on the others", () => {
        const adjust = (
            id: string,
            seq: number,
            applied: number,
            anchored: { before: number; after: number } | null,
        ): HistoryEventData => ({
            ...base(id, seq),
            kind: "ADJUST",
            progress: anchored
                ? { requested: applied, applied, ...anchored }
                : {
                      requested: applied,
                      applied,
                      before: 0,
                      after: applied,
                      relative: true,
                  },
        });
        const history = [
            adjust("a1", 0, 3, null),
            adjust("a2", 1, 2, null),
            adjust("a3", 2, 1, { before: 5, after: 6 }),
            adjust("a4", 3, -2, null),
        ];
        const progress = { target: null, min: 0, max: null };
        expect(
            deriveState(item({ history: history.slice(0, 2), progress })).value,
        ).toBe(5);
        expect(deriveState(item({ history, progress }))).toMatchObject({
            value: 4,
            peak: 6,
        });
    });
});

describe("reverts", () => {
    it("removes the reverted event and its reverted milestones from the fold", () => {
        const history = new HistoryBuilder()
            .method("e1", 4)
            .method("e2", 6)
            .milestone("ms-e2", "ms1", "e2")
            .revert("r1", "e2", ["ms-e2"]).events;
        const state = deriveState(item({ history }));
        expect(state.value).toBe(4);
        expect(state.completed).toBe(false);
        expect(state.milestoneFires).toEqual({});
        expect(state.effectiveEvents.map((e) => e.id)).toEqual(["e1"]);
    });

    it("keeps milestones that were not reverted with their cause", () => {
        const history = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1")
            .revert("r1", "e1", []).events;
        const state = deriveState(item({ history }));
        expect(state.value).toBe(0);
        expect(state.completed).toBe(true);
    });

    it("drops approvals of reverted milestone events", () => {
        const history = new HistoryBuilder()
            .method("e1", 10)
            .milestone("ms-e1", "ms1", "e1", [
                { actionId: "a1", status: "PENDING_APPROVAL" },
            ])
            .approval("ap1", "ms-e1", "a1", true)
            .revert("r1", "e1", ["ms-e1"]).events;
        expect(effectiveEvents(history).map((e) => e.id)).toEqual([]);
    });
});

describe("nextSeq", () => {
    it("is one past the highest seq", () => {
        expect(nextSeq(item())).toBe(0);
        expect(
            nextSeq(
                item({
                    history: new HistoryBuilder()
                        .method("e1", 1)
                        .method("e2", 1).events,
                }),
            ),
        ).toBe(2);
    });
});
