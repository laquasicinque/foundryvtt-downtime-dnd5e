import type {
    Id,
    ItemLocation,
    MilestoneActionKind,
    ProgressEventData,
} from "./data";

/** Which milestone action an undo step or blocker belongs to. */
export interface MilestoneActionStep {
    milestoneEventId: Id;
    actionId: Id;
}

/** COMPLETE / LOCK: derived state, removing the event is enough. */
export interface DerivedUndoStep extends MilestoneActionStep {
    kind: "DERIVED";
}

/**
 * ANNOUNCE: the message stays. Also imported results, whose action ran
 * where the item was exported (`MilestoneActionResult.imported`). Non-blocking.
 */
export interface NoUndoStep extends MilestoneActionStep {
    kind: "NONE";
    action: MilestoneActionKind;
}

/** GRANT_ITEM / APPLY_EFFECT: delete what was created. */
export interface DeleteDocumentsStep extends MilestoneActionStep {
    kind: "DELETE_DOCUMENTS";
    uuids: string[];
}

/** ADD_TRACKED_ITEM: delete the tracked items it added. */
export interface DeleteTrackedItemsStep extends MilestoneActionStep {
    kind: "DELETE_TRACKED_ITEMS";
    items: ItemLocation[];
}

/** ADJUST_PROGRESS: revert the event it wrote on the other item. */
export interface RevertAdjustmentStep extends MilestoneActionStep {
    kind: "REVERT_ADJUSTMENT";
    target: ItemLocation;
    eventId: Id;
}

/** MACRO: run its undo macro. */
export interface RunUndoMacroStep extends MilestoneActionStep {
    kind: "RUN_UNDO_MACRO";
    macroUuid: string;
}

export type UndoStep =
    | DerivedUndoStep
    | NoUndoStep
    | DeleteDocumentsStep
    | DeleteTrackedItemsStep
    | RevertAdjustmentStep
    | RunUndoMacroStep;

export interface MacroWithoutUndoBlocker extends MilestoneActionStep {
    kind: "MACRO_WITHOUT_UNDO";
}

/** A tracked item it added has progress of its own. */
export interface TrackedItemHasHistoryBlocker extends MilestoneActionStep {
    kind: "TRACKED_ITEM_HAS_HISTORY";
    item: ItemLocation;
}

/** The item it adjusted has newer changes. */
export interface AdjustmentNotLatestBlocker extends MilestoneActionStep {
    kind: "ADJUSTMENT_NOT_LATEST";
    target: ItemLocation;
    eventId: Id;
}

/** Reverting the adjustment on the other item is itself blocked. */
export interface AdjustmentBlockedBlocker extends MilestoneActionStep {
    kind: "ADJUSTMENT_BLOCKED";
    target: ItemLocation;
    reason: string;
}

export type RevertBlocker =
    | MacroWithoutUndoBlocker
    | TrackedItemHasHistoryBlocker
    | AdjustmentNotLatestBlocker
    | AdjustmentBlockedBlocker;

export interface RevertPlan {
    target: ProgressEventData;
    /**
     * Milestone events reverted along with the target (revertWithCause):
     * those it caused that no edit since still reaches without it, and
     * those edits since fired that they no longer reach without it.
     */
    revertedMilestoneEventIds: Id[];
    /** Milestone events like those that stay (revertWithCause false, or milestone deleted). */
    keptMilestoneEventIds: Id[];
    /**
     * Milestone events that stay because an edit of the item since still
     * reaches them without the target (see `planRevert`): the target's,
     * or another edit's. Saved with the revert as fired by that edit.
     */
    movedToEdits: MovedFiring[];
    /**
     * The SET (reason BOUNDS) to record with the revert for edits that
     * recorded none (they didn't move progress) when the item's bounds and
     * milestones as they are now keep a firing (`MovedFiring.causeEventId`
     * null). null otherwise.
     */
    editSet: {
        before: number;
        value: number;
        bounds: { min: number | null; max: number | null };
    } | null;
    undo: UndoStep[];
    blockers: RevertBlocker[];
}

/** A milestone event that a revert leaves to an edit of the item (`RevertPlan.movedToEdits`). */
export interface MovedFiring {
    milestoneEventId: Id;
    /** The edit's SET, its cause from then on. null: the one the revert records (`RevertPlan.editSet`). */
    causeEventId: Id | null;
    /** Where the milestone was when the edit reached it. Absent for repeating (EVERY) ones, whose `batchAt` says. */
    at?: number;
}

/**
 * Progress events that a revert being planned undoes before it gets to the
 * step being checked, per item (keyed by `locationKey`). Writes to other
 * items are undone newest first, so an older write is checked as if the
 * newer ones (and what their own reverts undo) were already gone.
 */
export type ScheduledReverts = Map<string, Set<Id>>;

/** Lookups into other items, injected by the GM-side executor. */
export interface RevertContext {
    /** Whether a tracked item created by ADD_TRACKED_ITEM has history of its own (`hasOwnHistory`). Missing items: false. */
    trackedItemHasHistory(location: ItemLocation): Promise<boolean>;
    /**
     * Whether an ADJUST_PROGRESS event on another item can itself be reverted:
     * it must be the latest there (once `scheduled` is undone), and its own
     * plan must be unblocked. Usually `checkAdjustmentOn`.
     */
    checkAdjustment(
        target: ItemLocation,
        eventId: Id,
        scheduled?: ScheduledReverts,
    ): Promise<
        { ok: true } | { ok: false; notLatest: boolean; reason: string }
    >;
}
