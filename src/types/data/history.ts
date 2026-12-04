/** History events: the source of truth for progress. Stored data unless marked otherwise. */
import type { Id, ItemLocation, StoreRef } from "./common";
import type { MethodKind } from "./methods";
import type { MilestoneAction, MilestoneActionKind } from "./milestones";
import type { CountsAs } from "./results";
import type { LocalizedText } from "../i18n";

export interface Contributor {
    actorUuid: string | null;
    actorName: string | null;
    userId: string | null;
    userName: string | null;
    userWasGM: boolean;
}

export interface EventBaseData {
    id: Id;
    /** Monotonic per item; the canonical order. */
    seq: number;
    /** ms epoch. null = unknown ("Date unknown"), never an error. */
    timestamp: number | null;
    contributor: Contributor;
    /** GM has reviewed this entry. */
    dismissed: boolean;
    /** GM-only. */
    note: string | null;
}

/**
 * A relative change, worked out from the value shown at the time (clamped
 * into the bounds then). METHOD and ADJUST events fold to `after`, so a
 * change made while the folded value sat outside the bounds (a bounds clamp
 * that was reverted) lands where the history says. LEGACY events (from v1,
 * whose snapshots may not chain) and `relative` ones fold by `applied`.
 */
export interface ProgressDelta {
    requested: number;
    /** After clamping: `after - before`. */
    applied: number;
    before: number;
    after: number;
    /**
     * Read from data stored without `after` (made by hand or through the
     * API, never recorded by the module): `before`/`after` are placeholders,
     * so the fold adds `applied` instead of landing on `after`.
     */
    relative?: true;
}

export interface BandSnapshot {
    id: Id;
    label: string;
    countsAs: CountsAs;
}

export interface RollSummary {
    formula: string;
    total: number;
    natural: number | null;
    /** Effective DC used for band resolution. */
    dc: number | null;
    dcSource: "METHOD" | "ACTIVITY" | null;
    rolled: {
        kind: "ABILITY" | "SKILL" | "TOOL" | "SAVE" | "CUSTOM";
        key: string;
        label: string;
        toolItemName?: string;
        activityName?: string;
    };
    rollMode: string;
    messageId: string | null;
}

export interface MethodEventData extends EventBaseData {
    kind: "METHOD";
    methodId: Id;
    method: { name: string; kind: MethodKind };
    band: BandSnapshot | null;
    roll: RollSummary | null;
    usageTier: number | null;
    progress: ProgressDelta;
}

export interface AdjustEventData extends EventBaseData {
    kind: "ADJUST";
    progress: ProgressDelta;
    /** ADJUST_PROGRESS: the action that wrote it. Absent in older data and on other adjustments. */
    cause?: ActionCause;
}

/**
 * The milestone action that made something outside its own event: a
 * tracked item it added, an adjustment it wrote, a document it granted.
 * A revert undoes only what names it, since an actor's store is flags its
 * owners can write and so may name anything.
 */
export interface ActionCause {
    store: StoreRef;
    itemId: Id;
    /** The MILESTONE event the action fired in. */
    milestoneEventId: Id;
    actionId: Id;
}

export interface SetEventData extends EventBaseData {
    kind: "SET";
    /**
     * BOUNDS: recorded by the GM's edit of the item: progress clamped into
     * changed bounds, or "mark complete" milestones moved to or below
     * progress caught up. Not on the revert stack (see `latestProgressEvent`).
     */
    reason: "MIGRATION" | "API" | "MANUAL" | "IMPORT" | "BOUNDS";
    value: number;
    before: number;
    /**
     * BOUNDS: the item's bounds as edited. The fold clamps progress into
     * them instead of setting `value`, so when a change before the edit is
     * reverted, progress lands where the edit would have put it without
     * that change. Absent elsewhere and in older data (the fold sets `value`).
     */
    bounds?: { min: number | null; max: number | null };
}

export interface LegacyEventData extends EventBaseData {
    kind: "LEGACY";
    actionName: string;
    methodId: Id | null;
    progress: ProgressDelta;
}

export type ActionStatus =
    | "APPLIED"
    | "PENDING_APPROVAL"
    | "REJECTED"
    | "FAILED"
    | "REVERTED";

export interface MilestoneActionResult {
    actionId: Id;
    /** Snapshot so history reads correctly if the action is edited/deleted. */
    kind: MilestoneActionKind;
    status: ActionStatus;
    /** Why it failed or similar: a key, so it reads in each viewer's language. Plain strings come from older data. */
    message: LocalizedText | string | null;
    /** Foundry documents created (GRANT_ITEM / APPLY_EFFECT), for reverting. */
    createdUuids: string[];
    /** Tracked items created by ADD_TRACKED_ITEM, for reverting. */
    createdItems: ItemLocation[];
    /** Event written by ADJUST_PROGRESS on the target item, for cascading reverts. */
    adjustedEvent: (ItemLocation & { eventId: Id }) | null;
    /** For GM_PICKS recipients: the actors the GM chose. */
    recipientUuids: string[];
    /**
     * MACRO: the action's undo macro when it ran, so it can still be undone
     * after the action is edited or removed. Absent in older data.
     */
    undoMacroUuid?: string;
    /**
     * PENDING_APPROVAL (in the MILESTONE event): what the action will do
     * once approved, as it fired. Approving runs this, never the item's
     * config at the time, which an actor's owners can change meanwhile.
     * Absent in older data.
     */
    held?: HeldAction;
    /**
     * Imported: the action ran (or was held) where the item was exported,
     * so nothing it did is here to undo or approve. Absent otherwise.
     */
    imported?: true;
}

/** A held action as it fired: what a GM approving it approves. */
export interface HeldAction {
    /** The action's config. */
    action: MilestoneAction;
    /** The acting actor of the change that fired it. */
    triggeringActorUuid: string | null;
    /**
     * Its recipients, found as it fired (none for actions without one, or
     * if none were found). GM_PICKS: who there was to pick from (the GM
     * picks among the actors `action` lists, or any contributor).
     */
    recipientUuids: string[];
    /**
     * ADJUST_PROGRESS: the item it adjusts (null: none was found). If it
     * has moved since, approving finds it again by its id, in the one
     * store that has it.
     */
    target?: ItemLocation | null;
}

/**
 * The milestone as it was when it fired, so history reads and reverts the
 * same after it's edited or removed.
 */
export interface MilestoneSnapshot {
    label: string;
    at: number;
    revertWithCause: boolean;
}

export interface MilestoneEventData extends EventBaseData {
    kind: "MILESTONE";
    milestoneId: Id;
    /**
     * The progress event that fired it. When that's reverted and an edit of
     * the item since still reaches the milestone, the revert makes it that
     * edit's SET (which comes after it), and `milestone.at` where the edit
     * reached it: see `RevertPlan.movedToEdits`.
     */
    causeEventId: Id;
    actions: MilestoneActionResult[];
    /** Absent in older data. */
    milestone?: MilestoneSnapshot;
    /**
     * Repeating (EVERY) milestones: the multiple of the step this firing
     * paid for. While the firing stands, that batch counts as paid even if
     * its cause is reverted. Absent for other milestones and in older data.
     */
    batchAt?: number;
}

export interface ApprovalEventData extends EventBaseData {
    kind: "APPROVAL";
    milestoneEventId: Id;
    actionId: Id;
    approved: boolean;
    /**
     * Outcome of running the action once approved (status APPLIED or FAILED,
     * created documents, chosen recipients), or REJECTED. Milestone events are
     * immutable, so this is where a delayed action's result lives. (One
     * exception for both: a macro or announcement runs just after its result
     * is saved, and if it fails, APPLIED becomes FAILED in place.)
     */
    result: MilestoneActionResult;
}

export interface RevertEventData extends EventBaseData {
    kind: "REVERT";
    /** The progress event popped off the stack. */
    targetEventId: Id;
    /** Milestone events reverted along with it (those with revertWithCause). */
    revertedMilestoneEventIds: Id[];
}

export interface StateEventData extends EventBaseData {
    kind: "STATE";
    locked?: boolean;
    completed?: boolean;
}

export type HistoryEventData =
    | MethodEventData
    | AdjustEventData
    | SetEventData
    | LegacyEventData
    | MilestoneEventData
    | ApprovalEventData
    | RevertEventData
    | StateEventData;

export type HistoryEventKind = HistoryEventData["kind"];

/** Events that change progress, i.e. the entries of the revert stack. */
export type ProgressEventData =
    | MethodEventData
    | AdjustEventData
    | SetEventData
    | LegacyEventData;
