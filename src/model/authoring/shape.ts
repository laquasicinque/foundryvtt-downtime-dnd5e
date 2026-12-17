/**
 * The item editor's simple controls: what kind of thing an item is (a goal,
 * a running count, or something that repeats), how much it takes, and the
 * plain "+N on a success" of a check. Each reads the item's data and writes
 * it back, so the simple controls and the detailed ones edit the same thing.
 * Everything returns new data; nothing mutates.
 */
import type {
    IdGenerator,
    MilestoneAction,
    MilestoneData,
    ResultBand,
    ResultTable,
    TrackedItemData,
} from "../../types/data";
import type { Translate } from "../../types/i18n";
import { repeatingMilestoneSize, type PresetId } from "./editing";

/** A goal has a target; a count and a repeating item don't, and repeating ones have an "every N" milestone. */
export type ItemShape = "goal" | "count" | "repeating";

export const ITEM_SHAPES: readonly ItemShape[] = ["goal", "count", "repeating"];

export function itemShape(item: TrackedItemData): ItemShape {
    if (item.progress.target !== null) return "goal";
    return item.milestones.some((m) => m.match === "EVERY")
        ? "repeating"
        : "count";
}

/** A repeating item's batch size: its first "every N" milestone's N. */
export function batchSize(item: TrackedItemData): number | null {
    return repeatingMilestoneSize(item.milestones);
}

const completes = (m: MilestoneData) =>
    m.actions.some((action) => action.kind === "COMPLETE");

/** Milestones that complete the item when it reaches its target. */
export function completionMilestones(item: TrackedItemData): MilestoneData[] {
    const target = item.progress.target;
    if (target === null) return [];
    return item.milestones.filter(
        (m) => m.match !== "EVERY" && m.at === target && completes(m),
    );
}

/**
 * Whether `milestone` holds only what choosing a shape puts there (complete,
 * lock, the default announcement), so changing shape can take it away
 * without losing anything the GM set up.
 */
function onlyShapeActions(milestone: MilestoneData): boolean {
    return milestone.actions.every(
        (action) =>
            action.kind === "COMPLETE" ||
            action.kind === "LOCK" ||
            (action.kind === "ANNOUNCE" && action.message === null),
    );
}

/**
 * Whether `milestone` is one the item's shape made and the simple controls
 * stand for ("done at N", "a batch every N"), holding nothing more.
 */
export function isShapeMilestone(
    item: TrackedItemData,
    milestone: MilestoneData,
): boolean {
    if (!onlyShapeActions(milestone)) return false;
    const shape = itemShape(item);
    if (shape === "goal")
        return completionMilestones(item).some((m) => m.id === milestone.id);
    if (shape === "repeating")
        return (
            item.milestones.find((m) => m.match === "EVERY")?.id ===
            milestone.id
        );
    return false;
}

function announce(newId: IdGenerator): MilestoneAction {
    return {
        id: newId(),
        kind: "ANNOUNCE",
        message: null,
        audience: "WORLD_DEFAULT",
    };
}

function completionMilestone(
    at: number,
    lock: boolean,
    newId: IdGenerator,
): MilestoneData {
    return {
        id: newId(),
        label: "",
        at,
        match: "CROSS",
        maxTimes: 1,
        revertWithCause: true,
        actions: [
            { id: newId(), kind: "COMPLETE" },
            ...(lock ? [{ id: newId(), kind: "LOCK" as const }] : []),
            announce(newId),
        ],
    };
}

const PRESET_FOR: Record<ItemShape, PresetId> = {
    goal: "goal",
    count: "open-ended",
    repeating: "repeating",
};

/**
 * `item` as another shape, keeping its methods, requirements and the
 * milestones the GM set up. A goal gets a target (`amount`) and a milestone
 * completing it there; a repeating item gets a milestone every `amount`.
 * Milestones the old shape made, holding nothing else, go with it.
 */
export function withShape(
    item: TrackedItemData,
    shape: ItemShape,
    amount: number,
    newId: IdGenerator,
    t: Translate,
): TrackedItemData {
    if (itemShape(item) === shape) return item;
    const size = Math.max(1, Math.round(amount) || 1);
    const oldTarget = item.progress.target;
    let milestones = item.milestones.filter((m) => !isShapeMilestone(item, m));
    let progress = {
        ...item.progress,
        // A maximum that sat on the target goes with it.
        max:
            oldTarget !== null && item.progress.max === oldTarget
                ? null
                : item.progress.max,
    };

    if (shape === "goal") {
        progress = {
            ...progress,
            target: size,
            max: progress.max === null ? size : Math.max(progress.max, size),
        };
        if (
            !milestones.some(
                (m) => m.match !== "EVERY" && m.at === size && completes(m),
            )
        )
            milestones = [
                ...milestones,
                completionMilestone(size, false, newId),
            ];
    } else {
        progress = { ...progress, target: null };
        if (
            shape === "repeating" &&
            !milestones.some((m) => m.match === "EVERY")
        )
            milestones = [
                ...milestones,
                {
                    id: newId(),
                    label: t("downtime-dnd5e.Preset.BatchComplete"),
                    at: size,
                    match: "EVERY",
                    maxTimes: null,
                    revertWithCause: true,
                    actions: [announce(newId)],
                },
            ];
    }
    return { ...item, preset: PRESET_FOR[shape], progress, milestones };
}

/** A repeating item with its batch size (its first "every N" milestone) set to `size`. */
export function withBatchSize(
    item: TrackedItemData,
    size: number,
): TrackedItemData {
    const first = item.milestones.find((m) => m.match === "EVERY");
    if (!first || !Number.isFinite(size) || size < 1) return item;
    return {
        ...item,
        milestones: item.milestones.map((m) =>
            m === first ? { ...m, at: size } : m,
        ),
    };
}

/** Whether reaching the target also locks the item (every completion milestone locks). */
export function locksWhenDone(item: TrackedItemData): boolean {
    const milestones = completionMilestones(item);
    return (
        milestones.length > 0 &&
        milestones.every((m) => m.actions.some((a) => a.kind === "LOCK"))
    );
}

/**
 * Reaching the target locks the item, or stops locking it. A goal with no
 * milestone completing it at its target gets one (completing and locking).
 */
export function withLockWhenDone(
    item: TrackedItemData,
    lock: boolean,
    newId: IdGenerator,
): TrackedItemData {
    const target = item.progress.target;
    if (target === null) return item;
    const completion = new Set(completionMilestones(item).map((m) => m.id));
    if (completion.size === 0)
        return lock
            ? {
                  ...item,
                  milestones: [
                      ...item.milestones,
                      completionMilestone(target, true, newId),
                  ],
              }
            : item;
    return {
        ...item,
        milestones: item.milestones.map((m) => {
            if (!completion.has(m.id)) return m;
            const locks = m.actions.some((a) => a.kind === "LOCK");
            if (lock === locks) return m;
            if (!lock)
                return {
                    ...m,
                    actions: m.actions.filter((a) => a.kind !== "LOCK"),
                };
            // Right after "mark complete", where the presets put it.
            const at = m.actions.findIndex((a) => a.kind === "COMPLETE") + 1;
            return {
                ...m,
                actions: m.actions.toSpliced(at, 0, {
                    id: newId(),
                    kind: "LOCK",
                }),
            };
        }),
    };
}

const plainStatic = (band: ResultBand, countsAs: ResultBand["countsAs"]) =>
    !band.label &&
    band.countsAs === countsAs &&
    band.effect.delta.kind === "STATIC";

/**
 * What a success is worth when `table` is the plain "meet the DC → +N,
 * otherwise nothing" table a check starts with; null for any other table
 * (one the GM customised, or a check's no-DC table).
 */
export function simpleSuccessAmount(table: ResultTable): number | null {
    if (table.bands.length !== 2) return null;
    const [pass, otherwise] = table.bands as [ResultBand, ResultBand];
    const condition = pass.when.length === 1 ? pass.when[0]! : null;
    const meetsDc =
        condition?.on === "MARGIN" &&
        condition.op === "gte" &&
        condition.value === 0;
    const nothingOtherwise =
        otherwise.when.length === 0 &&
        otherwise.effect.delta.kind === "STATIC" &&
        otherwise.effect.delta.value === 0;
    if (
        !meetsDc ||
        !nothingOtherwise ||
        !plainStatic(pass, "SUCCESS") ||
        !plainStatic(otherwise, "FAILURE") ||
        pass.effect.delta.kind !== "STATIC"
    )
        return null;
    return pass.effect.delta.value;
}

/** The plain table (see `simpleSuccessAmount`) with a success worth `amount`. */
export function withSimpleSuccessAmount(
    table: ResultTable,
    amount: number,
): ResultTable {
    if (simpleSuccessAmount(table) === null || !Number.isFinite(amount))
        return table;
    const [pass, ...rest] = table.bands;
    return {
        bands: [
            { ...pass!, effect: { delta: { kind: "STATIC", value: amount } } },
            ...rest,
        ],
    };
}
