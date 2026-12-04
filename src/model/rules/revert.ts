import {
    actionResults,
    deriveState,
    effectiveEvents,
    nextSeq,
    revertedEventIds,
} from "./derive";

import type {
    Contributor,
    EventBaseData,
    HistoryEventData,
    Id,
    ItemLocation,
    MilestoneEventData,
    ProgressEventData,
    RevertEventData,
    SetEventData,
    TrackedItemData,
} from "../../types/data";
import { isEditSet, isProgressEvent } from "./events";
import { milestoneHits, repeatFloor } from "./milestones";
import { clampProgress } from "./progress";

import type {
    MilestoneActionStep,
    MovedFiring,
    RevertPlan,
    RevertContext,
    ScheduledReverts,
} from "../../types/revert";

/**
 * History is a stack: only the latest non-reverted progress
 * event can be reverted, together with what it caused. A SET recorded by
 * an edit of the item (`isEditSet`) isn't on it: reverting it alone would
 * leave the edit in place with progress outside it (editing the item again
 * is how to change it), and reverting the change before it reverts past
 * it (see `planRevert`).
 */
export function latestProgressEvent(
    item: TrackedItemData,
): ProgressEventData | null {
    const events = effectiveEvents(item.history)
        .filter(isProgressEvent)
        .filter((event) => !isEditSet(event));
    return events.at(-1) ?? null;
}

/**
 * Whether a tracked item has history that still counts: anything not
 * reverted. An item whose own changes were all reverted can be removed.
 */
export function hasOwnHistory(
    item: TrackedItemData | null | undefined,
): boolean {
    return !!item && effectiveEvents(item.history).length > 0;
}

/** Key of an item in `ScheduledReverts`. */
export function locationKey({ store, itemId }: ItemLocation): string {
    return JSON.stringify([
        store.kind === "WORLD" ? null : store.actorUuid,
        itemId,
    ]);
}

const PLANNER: Contributor = {
    actorUuid: null,
    actorName: null,
    userId: null,
    userName: null,
    userWasGM: true,
};

/** The item as it will be once `eventIds` are reverted. For planning only, never saved. */
function withReverted(
    item: TrackedItemData,
    eventIds: ReadonlySet<Id> | undefined,
): TrackedItemData {
    if (!eventIds?.size) return item;
    const seq = nextSeq(item);
    const planned = [...eventIds].map((eventId, i): RevertEventData => ({
        id: `planned-revert:${eventId}`,
        seq: seq + i,
        timestamp: null,
        contributor: PLANNER,
        dismissed: false,
        note: null,
        kind: "REVERT",
        targetEventId: eventId,
        revertedMilestoneEventIds: [],
    }));
    return { ...item, history: [...item.history, ...planned] };
}

/**
 * `RevertContext.checkAdjustment` for the item an ADJUST_PROGRESS action
 * wrote to (at `location`): nothing to undo when the item is gone, the
 * event was already reverted there, or was never saved there (a commit that
 * failed part-way saved the milestone but not the target); otherwise it
 * must be the item's latest change, once the writes `scheduled` before it
 * are undone, and revertable itself. What its own revert would undo is
 * added to `scheduled`.
 */
export async function checkAdjustmentOn(
    target: TrackedItemData | null,
    eventId: Id,
    ctx: RevertContext,
    location?: ItemLocation,
    scheduled: ScheduledReverts = new Map(),
): ReturnType<RevertContext["checkAdjustment"]> {
    if (
        !target ||
        !target.history.some((e) => e.id === eventId) ||
        revertedEventIds(target.history).has(eventId)
    )
        return { ok: true };
    const earlier = location ? scheduled.get(locationKey(location)) : undefined;
    if (earlier?.has(eventId)) return { ok: true };
    const whenReached = withReverted(target, earlier);
    if (latestProgressEvent(whenReached)?.id !== eventId)
        return {
            ok: false,
            notLatest: true,
            reason: `${target.name} has newer changes`,
        };
    const plan = await planRevert(whenReached, ctx, scheduled);
    if (plan && !canRevert(plan))
        return {
            ok: false,
            notLatest: false,
            reason: `${target.name} can't be reverted`,
        };
    return { ok: true };
}

/** Whether a milestone event goes when its cause is reverted. A removed milestone goes by how it was when it fired (older events: kept). */
function revertsWithCause(
    item: TrackedItemData,
    event: MilestoneEventData,
): boolean {
    const milestone = item.milestones.find((m) => m.id === event.milestoneId);
    return (
        milestone?.revertWithCause ?? event.milestone?.revertWithCause ?? false
    );
}

/**
 * Where the milestone firings that hang on `target` stand once it's
 * reverted: its own, and those edits of the item since fired (their SETs
 * stay: see `latestProgressEvent`). The edits are replayed without it,
 * oldest first, and each keeps the firings it still reaches: those
 * progress passes as the edit moves it, as for a SET (a raised minimum
 * jumping over a CROSS milestone or paying a batch, an EXACT one landed
 * on), and "mark complete" CROSS milestones at or below progress as the
 * edit leaves it while they haven't fired and the item isn't complete
 * (`catchUpOnEdit`). One kept by an edit other than its cause is `moved`
 * to it. The rest go with the target (`lapsed`: those an edit fired), as
 * their milestone says, so they fire again when progress gets there:
 * lowering the target below progress completed the item, so reverting the
 * progress that got there takes the completion back, unless what's left
 * still reaches it (then it stays, as the edit's).
 *
 * Last comes the item as it is now: an edit that didn't move progress
 * recorded no SET, so its bounds and milestones are only known as they
 * are now. If those keep a firing, the revert records that SET
 * (`editSet`), and the firing is moved to it.
 *
 * The target's milestones are placed where they are now, an edit's where
 * they were when it fired them. An edit's firing whose milestone can't be
 * placed (removed, from older data) stays, as do those whose milestone
 * doesn't revert with its cause (`revertsWithCause`).
 */
function firingsWithout(
    item: TrackedItemData,
    events: HistoryEventData[],
    target: ProgressEventData,
): {
    lapsed: Set<Id>;
    moved: MovedFiring[];
    editSet: RevertPlan["editSet"];
} {
    const edits = events.filter(
        (event): event is SetEventData =>
            event.kind === "SET" && event.seq > target.seq && isEditSet(event),
    );
    const editIds = new Set(edits.map((edit) => edit.id));
    const firings = events.filter(
        (event): event is MilestoneEventData =>
            event.kind === "MILESTONE" &&
            (event.causeEventId === target.id ||
                editIds.has(event.causeEventId)) &&
            revertsWithCause(item, event),
    );
    const moved: MovedFiring[] = [];
    let editSet: RevertPlan["editSet"] = null;
    if (firings.length === 0) return { lapsed: new Set(), moved, editSet };

    // `now`: as the item is now (where a removed milestone isn't), rather
    // than as the firing's cause had it.
    const placed = (firing: MilestoneEventData, now = false) => {
        const milestone = item.milestones.find(
            (m) => m.id === firing.milestoneId,
        );
        if (now && !milestone) return null;
        const at =
            now || firing.causeEventId === target.id
                ? (milestone?.at ?? firing.milestone?.at)
                : (firing.milestone?.at ?? milestone?.at);
        if (at === undefined) return null;
        return {
            at,
            match: milestone?.match ?? "CROSS",
            maxTimes: milestone ? milestone.maxTimes : null,
            completes: firing.actions.some((a) => a.kind === "COMPLETE"),
        };
    };
    // Those that may move (the rest stay where they are).
    const movable = new Set(
        firings
            .filter((f) => f.causeEventId === target.id || placed(f) !== null)
            .map((f) => f.id),
    );
    // Not kept by an edit (yet): left out of the replay.
    const unplaced = new Set(movable);
    // The item without the target and the firings not kept: before `seq`,
    // and the kept ones wherever they are.
    const replay = (seq: number) =>
        deriveState(
            withReverted(
                {
                    ...item,
                    history: item.history.filter(
                        (e) =>
                            e.kind === "REVERT" ||
                            e.seq < seq ||
                            movable.has(e.id) ||
                            (e.kind === "APPROVAL" &&
                                movable.has(e.milestoneEventId)),
                    ),
                },
                new Set([target.id, ...unplaced]),
            ),
        );

    // The edits' SETs, then the item as it is now (edit: null).
    const steps = [
        ...edits.map((edit) => ({ edit, seq: edit.seq })),
        { edit: null, seq: Infinity },
    ];
    for (const { edit, seq } of steps) {
        const keep = (firing: MilestoneEventData, at: number) => {
            unplaced.delete(firing.id);
            if (edit && firing.causeEventId === edit.id) return;
            moved.push({
                milestoneEventId: firing.id,
                causeEventId: edit?.id ?? null,
                ...(firing.batchAt === undefined && { at }),
            });
        };
        const waiting = () => firings.filter((f) => unplaced.has(f.id));

        // As the fold does: see `SetEventData.bounds`.
        const before = replay(seq);
        const after =
            edit && !edit.bounds
                ? edit.value
                : clampProgress(before.rawValue, edit?.bounds ?? item.progress);
        const kept = moved.length;
        // What progress passes, as for a SET (see `detectFirings`).
        const fires = { ...before.milestoneFires };
        const hit: Record<Id, number> = {};
        for (const firing of waiting()) {
            const milestone = placed(firing, !edit);
            if (!milestone) continue;
            const id = firing.milestoneId;
            const { batchAt } = firing;
            const passes =
                batchAt !== undefined
                    ? Math.max(
                          before.rawValue,
                          repeatFloor(before.peak, before.paidThrough, id),
                      ) < batchAt && batchAt <= after
                    : milestoneHits(milestone, before.rawValue, after) >
                      (hit[id] ?? 0);
            if (
                !passes ||
                (milestone.maxTimes !== null &&
                    (fires[id] ?? 0) >= milestone.maxTimes)
            )
                continue;
            fires[id] = (fires[id] ?? 0) + 1;
            hit[id] = (hit[id] ?? 0) + 1;
            keep(firing, milestone.at);
        }

        // Then completion catch-ups, as the edit fired them after the clamp.
        const now = replay(seq);
        const caughtUp = new Set<Id>();
        for (const firing of waiting()) {
            const milestone = placed(firing, !edit);
            const id = firing.milestoneId;
            if (
                milestone?.match === "CROSS" &&
                firing.batchAt === undefined &&
                milestone.completes &&
                milestone.at <= after &&
                !now.completed &&
                (now.milestoneFires[id] ?? 0) === 0 &&
                (milestone.maxTimes === null || milestone.maxTimes > 0) &&
                !caughtUp.has(id)
            ) {
                caughtUp.add(id);
                keep(firing, milestone.at);
            }
        }
        if (!edit && moved.length > kept)
            editSet = {
                before: before.rawValue,
                value: after,
                bounds: { min: item.progress.min, max: item.progress.max },
            };
    }

    const lapsed = new Set(
        firings
            .filter((f) => unplaced.has(f.id) && f.causeEventId !== target.id)
            .map((f) => f.id),
    );
    return { lapsed, moved, editSet };
}

/**
 * The item with the milestone events a revert leaves to edits
 * (`RevertPlan.movedToEdits`) as fired by them: caused by the edit's SET,
 * at the place the edit reached the milestone. Reverting a change before
 * the edit later takes them back if the edit no longer reaches them.
 * `editSetId`: the SET recorded for `RevertPlan.editSet`, if any.
 */
export function moveFiringsToEdits(
    item: TrackedItemData,
    moved: readonly MovedFiring[],
    editSetId: Id | null = null,
): TrackedItemData {
    if (moved.length === 0) return item;
    const byId = new Map(moved.map((move) => [move.milestoneEventId, move]));
    return {
        ...item,
        history: item.history.map((event) => {
            const move = byId.get(event.id);
            const causeEventId = move?.causeEventId ?? editSetId;
            if (!move || !causeEventId || event.kind !== "MILESTONE")
                return event;
            return {
                ...event,
                causeEventId,
                ...(event.milestone &&
                    move.at !== undefined && {
                        milestone: { ...event.milestone, at: move.at },
                    }),
            };
        }),
    };
}

/**
 * What reverting the item's latest change involves. Undo steps come newest
 * first (the reverse of the order they were done in), so an item that one
 * change wrote to several times is reverted back one write at a time.
 * `scheduled`: see `ScheduledReverts`; the plan adds its own writes to it.
 * Edits of the item since stay (`latestProgressEvent`): milestones they
 * fired that progress no longer reaches go too, and those of the target's
 * they still reach stay, as theirs (`firingsWithout`).
 */
export async function planRevert(
    item: TrackedItemData,
    ctx: RevertContext,
    scheduled: ScheduledReverts = new Map(),
): Promise<RevertPlan | null> {
    const target = latestProgressEvent(item);
    if (!target) return null;

    const events = effectiveEvents(item.history);
    const results = actionResults(events);
    const { lapsed, moved, editSet } = firingsWithout(item, events, target);
    const stay = new Set(moved.map((move) => move.milestoneEventId));
    const caused = events.filter(
        (event): event is MilestoneEventData =>
            event.kind === "MILESTONE" &&
            !stay.has(event.id) &&
            (event.causeEventId === target.id || lapsed.has(event.id)),
    );

    const plan: RevertPlan = {
        target,
        revertedMilestoneEventIds: [],
        keptMilestoneEventIds: [],
        movedToEdits: moved,
        editSet,
        undo: [],
        blockers: [],
    };

    // Newest first (see above); the id lists are put back in order at the end.
    for (const milestoneEvent of [...caused].reverse()) {
        const milestone = item.milestones.find(
            (m) => m.id === milestoneEvent.milestoneId,
        );
        if (!revertsWithCause(item, milestoneEvent)) {
            plan.keptMilestoneEventIds.push(milestoneEvent.id);
            continue;
        }
        plan.revertedMilestoneEventIds.push(milestoneEvent.id);

        for (const original of [...milestoneEvent.actions].reverse()) {
            const result =
                results.get(`${milestoneEvent.id}:${original.actionId}`) ??
                original;
            if (result.status !== "APPLIED") continue; // pending/rejected/failed: nothing to undo

            const ids: MilestoneActionStep = {
                milestoneEventId: milestoneEvent.id,
                actionId: result.actionId,
            };
            // Imported: it ran where the item was exported, so what it did
            // outside the item isn't here to undo (COMPLETE / LOCK are the item's).
            if (
                result.imported &&
                result.kind !== "COMPLETE" &&
                result.kind !== "LOCK"
            ) {
                plan.undo.push({ kind: "NONE", action: result.kind, ...ids });
                continue;
            }
            switch (result.kind) {
                case "COMPLETE":
                case "LOCK":
                    plan.undo.push({ kind: "DERIVED", ...ids });
                    break;
                case "ANNOUNCE":
                    plan.undo.push({
                        kind: "NONE",
                        action: result.kind,
                        ...ids,
                    });
                    break;
                case "GRANT_ITEM":
                case "APPLY_EFFECT":
                    plan.undo.push({
                        kind: "DELETE_DOCUMENTS",
                        uuids: result.createdUuids,
                        ...ids,
                    });
                    break;
                case "ADD_TRACKED_ITEM": {
                    for (const created of result.createdItems) {
                        if (await ctx.trackedItemHasHistory(created)) {
                            plan.blockers.push({
                                kind: "TRACKED_ITEM_HAS_HISTORY",
                                item: created,
                                ...ids,
                            });
                        }
                    }
                    plan.undo.push({
                        kind: "DELETE_TRACKED_ITEMS",
                        items: result.createdItems,
                        ...ids,
                    });
                    break;
                }
                case "ADJUST_PROGRESS": {
                    if (!result.adjustedEvent) break; // never wrote an event
                    const { eventId, ...location } = result.adjustedEvent;
                    const check = await ctx.checkAdjustment(
                        location,
                        eventId,
                        scheduled,
                    );
                    // Older writes to the same item are checked without it.
                    const key = locationKey(location);
                    scheduled.set(
                        key,
                        new Set([...(scheduled.get(key) ?? []), eventId]),
                    );
                    if (!check.ok) {
                        plan.blockers.push(
                            check.notLatest
                                ? {
                                      kind: "ADJUSTMENT_NOT_LATEST",
                                      target: location,
                                      eventId,
                                      ...ids,
                                  }
                                : {
                                      kind: "ADJUSTMENT_BLOCKED",
                                      target: location,
                                      reason: check.reason,
                                      ...ids,
                                  },
                        );
                    }
                    plan.undo.push({
                        kind: "REVERT_ADJUSTMENT",
                        target: location,
                        eventId,
                        ...ids,
                    });
                    break;
                }
                case "MACRO": {
                    const action = milestone?.actions.find(
                        (a) => a.id === result.actionId,
                    );
                    // The current action's undo macro, else the one it had when it ran.
                    const undoMacroUuid =
                        (action?.kind === "MACRO"
                            ? action.undoMacroUuid
                            : null) ||
                        result.undoMacroUuid ||
                        original.undoMacroUuid ||
                        null;
                    if (undoMacroUuid) {
                        plan.undo.push({
                            kind: "RUN_UNDO_MACRO",
                            macroUuid: undoMacroUuid,
                            ...ids,
                        });
                    } else {
                        plan.blockers.push({
                            kind: "MACRO_WITHOUT_UNDO",
                            ...ids,
                        });
                    }
                    break;
                }
            }
        }
    }
    plan.revertedMilestoneEventIds.reverse();
    plan.keptMilestoneEventIds.reverse();
    return plan;
}

export function canRevert(plan: RevertPlan): boolean {
    return plan.blockers.length === 0;
}

/** The REVERT event to append once every undo step has succeeded. */
export function revertEventFor(
    plan: RevertPlan,
    base: Omit<EventBaseData, "dismissed" | "note"> &
        Partial<Pick<EventBaseData, "dismissed" | "note">>,
): RevertEventData {
    return {
        dismissed: false,
        note: null,
        ...base,
        kind: "REVERT",
        targetEventId: plan.target.id,
        revertedMilestoneEventIds: [...plan.revertedMilestoneEventIds],
    };
}
