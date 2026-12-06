import type { Problem } from "./problems";
import type {
    Id,
    MilestoneAction,
    MilestoneData,
    ProgressConfig,
    Recipient,
    StoreRef,
    TrackedItemData,
} from "../../types/data";
import type { I18nKey, Translate } from "../../types/i18n";

/**
 * How many times a progress change from `before` to `after` (post-clamp) hits
 * the milestone, ignoring fire limits.
 *
 * - CROSS: upward only in v1, `before < at <= after` → 0 or 1.
 * - EXACT: lands on `at` after clamping, from any direction, and only when
 *   the value actually moved onto it (staying put at `at` doesn't re-fire) → 0 or 1.
 * - EVERY: once per positive multiple of `at` passed on the way up, so one big
 *   change can fire several times (repeating downtimes: "every 8 hours, a batch").
 */
export function milestoneHits(
    milestone: Pick<MilestoneData, "match" | "at">,
    before: number,
    after: number,
): number {
    switch (milestone.match) {
        case "CROSS":
            return before < milestone.at && after >= milestone.at ? 1 : 0;
        case "EXACT":
            return after === milestone.at && before !== milestone.at ? 1 : 0;
        case "EVERY": {
            if (milestone.at <= 0 || after <= before) return 0;
            const multiples = (value: number) =>
                Math.max(0, Math.floor(value / milestone.at));
            return multiples(after) - multiples(before);
        }
    }
}

export function hitsMilestone(
    milestone: MilestoneData,
    before: number,
    after: number,
): boolean {
    return milestoneHits(milestone, before, after) > 0;
}

export interface MilestoneFiring {
    milestone: MilestoneData;
    /** EVERY: the multiple of its step this firing pays for. null otherwise. */
    batchAt: number | null;
}

/**
 * Where a repeating milestone's batches count from: the item's `peak`, or
 * higher if a firing that still stands paid for a later batch (its cause was
 * reverted, the firing kept).
 */
export function repeatFloor(
    peak: number,
    paidThrough: Readonly<Record<Id, number>>,
    milestoneId: Id,
): number {
    return Math.max(peak, paidThrough[milestoneId] ?? peak);
}

/**
 * Milestone firings for this change, in definition order. A milestone appears
 * once per firing (EVERY can fire several times), capped by `maxTimes`.
 * `fires` is the current derived fire count per milestone. `peak` and
 * `paidThrough` are the item's derived values before the change: EVERY pays
 * only for multiples above them (`repeatFloor`), so a batch already reached
 * doesn't pay again when progress dips and comes back. A GM's SET that lowers
 * progress resets both.
 */
export function detectFirings(
    milestones: MilestoneData[],
    before: number,
    after: number,
    fires: Record<Id, number>,
    peak: number = before,
    paidThrough: Readonly<Record<Id, number>> = {},
): MilestoneFiring[] {
    return milestones.flatMap((milestone) => {
        const already = fires[milestone.id] ?? 0;
        const every = milestone.match === "EVERY";
        const from = every
            ? Math.max(before, repeatFloor(peak, paidThrough, milestone.id))
            : before;
        const hits = milestoneHits(milestone, from, after);
        const allowed =
            milestone.maxTimes === null
                ? hits
                : Math.max(0, Math.min(hits, milestone.maxTimes - already));
        // The first multiple above `from` (milestoneHits counts from there).
        const firstBatch = every
            ? Math.max(0, Math.floor(from / milestone.at)) + 1
            : 0;
        return Array.from({ length: allowed }, (_, i) => ({
            milestone,
            batchAt: every ? (firstBatch + i) * milestone.at : null,
        }));
    });
}

/** The milestones of `detectFirings`, one entry per firing. */
export function detectMilestones(
    ...args: Parameters<typeof detectFirings>
): MilestoneData[] {
    return detectFirings(...args).map((firing) => firing.milestone);
}

/** Whether a milestone marks the item complete when it fires. */
export function completesItem(milestone: MilestoneData): boolean {
    return milestone.actions.some((action) => action.kind === "COMPLETE");
}

/** The milestones of `edited` that an edit added, or moved from where `previous` had them. */
function movedOrAdded(
    previous: readonly MilestoneData[],
    edited: readonly MilestoneData[],
): MilestoneData[] {
    const placed = new Map(previous.map((m) => [m.id, m.at]));
    return edited.filter((m) => placed.get(m.id) !== m.at);
}

/**
 * What a GM's edit of an item's milestones (`previous` → `edited`) fires
 * when saved, as if progress had crossed them: the "mark complete" CROSS
 * milestones it moved or added to at or below progress (`value`, as the
 * edit leaves it) that haven't fired, so lowering the target below
 * progress completes the item. None if the item is complete already.
 * Other milestones there don't fire (`waitingOnEdit`). The command saving
 * the edit and the editor's warning both go by this.
 */
export function catchUpOnEdit(
    previous: readonly MilestoneData[],
    edited: readonly MilestoneData[],
    value: number,
    fires: Readonly<Record<Id, number>>,
    completed: boolean,
): MilestoneData[] {
    if (completed) return [];
    return movedOrAdded(previous, edited).filter(
        (m) =>
            m.match === "CROSS" &&
            completesItem(m) &&
            m.at <= value &&
            (fires[m.id] ?? 0) === 0 &&
            (m.maxTimes === null || m.maxTimes > 0),
    );
}

/**
 * The CROSS milestones a GM's edit moved or added to at or below progress
 * that saving doesn't fire (all but `caughtUp`, see `catchUpOnEdit`) and
 * that can still fire: they fire once progress drops below them and
 * crosses them again. `before` and `after`: progress shown before the edit
 * and as the edit leaves it (those a raised minimum jumps progress over
 * fire when it's saved, so they aren't included).
 */
export function waitingOnEdit(
    previous: readonly MilestoneData[],
    edited: readonly MilestoneData[],
    before: number,
    after: number,
    fires: Readonly<Record<Id, number>>,
    caughtUp: readonly MilestoneData[],
): MilestoneData[] {
    const caught = new Set(caughtUp.map((m) => m.id));
    const reached = Math.min(before, after);
    return movedOrAdded(previous, edited).filter(
        (m) =>
            m.match === "CROSS" &&
            !caught.has(m.id) &&
            m.at <= reached &&
            (m.maxTimes === null || (fires[m.id] ?? 0) < m.maxTimes),
    );
}

/** The first repeating (EVERY) milestone, if the item has one. */
export function repeatingMilestone(
    milestones: readonly MilestoneData[],
): MilestoneData | null {
    return milestones.find((m) => m.match === "EVERY" && m.at > 0) ?? null;
}

/**
 * Progress through the current batch of a repeating milestone. Given the
 * item's `peak`, batches already reached count as done, so after a dip
 * `inBatch` is negative until progress is back where the next batch starts.
 */
export function repeatProgress(
    value: number,
    every: number,
    peak: number = value,
): { inBatch: number; size: number; batches: number } {
    const batches = Math.max(0, Math.floor(Math.max(value, peak) / every));
    return {
        inBatch: value - batches * every,
        size: every,
        batches,
    };
}

/** Who an action gives something to, for the actions that have a recipient. */
export function actionRecipient(
    action: MilestoneAction | undefined,
): Recipient | null {
    switch (action?.kind) {
        case "GRANT_ITEM":
        case "APPLY_EFFECT":
        case "ADD_TRACKED_ITEM":
            return action.recipient;
        default:
            return null;
    }
}

export interface MilestoneCheckContext {
    store: StoreRef;
    progress: ProgressConfig;
    /** Other items in the same store (ADJUST_PROGRESS targets). */
    items: readonly TrackedItemData[];
    t: Translate;
}

const P = "downtime-dnd5e.Milestone.Problem";

function recipientProblems(
    recipient: Recipient | null,
    ctx: MilestoneCheckContext,
): Problem[] {
    if (!recipient) return [];
    if (recipient.type === "OWNING_ACTOR" && ctx.store.kind === "WORLD")
        return [{ message: ctx.t(`${P}.WorldOwner`), blocking: true }];
    if (recipient.type === "ACTOR" && recipient.actorUuids.length === 0)
        return [{ message: ctx.t(`${P}.AddCharacter`), blocking: true }];
    return [];
}

/** Problems with one action as configured, for the editor. */
export function actionProblems(
    action: MilestoneAction,
    ctx: MilestoneCheckContext,
): Problem[] {
    const block = (key: I18nKey): Problem => ({
        message: ctx.t(key),
        blocking: true,
    });
    const warn = (key: I18nKey): Problem => ({
        message: ctx.t(key),
        blocking: false,
    });
    switch (action.kind) {
        case "GRANT_ITEM":
            return [
                ...(action.sourceUuid ? [] : [block(`${P}.DropItem`)]),
                ...recipientProblems(action.recipient, ctx),
            ];
        case "APPLY_EFFECT":
            return [
                ...(action.sourceUuid ? [] : [block(`${P}.DropEffect`)]),
                ...recipientProblems(action.recipient, ctx),
            ];
        case "ADD_TRACKED_ITEM":
            return [
                ...(action.template.name.trim()
                    ? []
                    : [block(`${P}.PickTemplate`)]),
                ...(action.store === "RECIPIENT_ACTOR"
                    ? action.recipient
                        ? recipientProblems(action.recipient, ctx)
                        : [block(`${P}.ChooseRecipient`)]
                    : []),
            ];
        case "ADJUST_PROGRESS": {
            if (action.ref.kind === "SELF") return [block(`${P}.AdjustSelf`)];
            const problems: Problem[] = [];
            const targetId = action.ref.id;
            if (!ctx.items.some((i) => i.id === targetId))
                problems.push(warn(`${P}.AdjustTargetMissing`));
            if (action.delta === 0) problems.push(warn(`${P}.AdjustZero`));
            return problems;
        }
        case "MACRO":
            return [
                ...(action.macroUuid ? [] : [block(`${P}.DropMacro`)]),
                ...(action.undoMacroUuid ? [] : [warn(`${P}.NoUndoMacro`)]),
            ];
        default:
            return [];
    }
}

/** Problems with a milestone's own settings (not its actions), for the editor. */
export function milestoneProblems(
    milestone: MilestoneData,
    ctx: MilestoneCheckContext,
): Problem[] {
    const { t } = ctx;
    const problems: Problem[] = [];
    const { min, max } = ctx.progress;
    if (milestone.match === "EVERY" && !(milestone.at > 0))
        problems.push({ message: t(`${P}.RepeatStep`), blocking: true });
    if (max !== null && milestone.at > max)
        problems.push({
            message: t(`${P}.AboveMax`, { max }),
            blocking: false,
        });
    // Progress can't cross it from below: see catchUpOnEdit for what saving fires.
    if (milestone.match === "CROSS" && min !== null && milestone.at <= min)
        problems.push({
            message: t(
                completesItem(milestone)
                    ? `${P}.CompleteBelowMin`
                    : `${P}.CrossBelowMin`,
                { min, at: milestone.at },
            ),
            blocking: false,
        });
    if (milestone.match === "EXACT" && min !== null && milestone.at < min)
        problems.push({
            message: t(`${P}.BelowMin`, { min }),
            blocking: false,
        });
    return problems;
}
