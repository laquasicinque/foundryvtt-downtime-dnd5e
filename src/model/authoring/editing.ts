/**
 * Pure helpers for editors: result tables, method defaults and
 * presets. Everything returns new data; nothing mutates.
 */
import type {
    BandCondition,
    CategoryData,
    DeltaSpec,
    Id,
    ManualMethodData,
    MethodData,
    MethodKind,
    MilestoneAction,
    MilestoneData,
    Recipient,
    ResultBand,
    ResultTable,
    TrackedItemData,
    TrackedItemTemplate,
    UsageRule,
    UsageTier,
    IdGenerator,
} from "../../types/data";
import type { I18nKey, Translate } from "../../types/i18n";
import type { ItemChanges } from "../../types/commands";
import { SCHEMA_VERSION } from "../storage/schema";
import { isOneOf } from "../../lib/guards";
import { isRecord } from "../../lib/values";

// ── Result tables ────────────────────────────────────────────────────────────

export function otherwiseBand(newId: IdGenerator, value = 0): ResultBand {
    return {
        id: newId(),
        label: "",
        when: [],
        effect: { delta: { kind: "STATIC", value } },
        countsAs: "FAILURE",
    };
}

/**
 * Default table. With a DC, the DC is the lowest success band:
 * `meet the DC → +1 (success)`, `otherwise → +0 (failure)`. Without a DC,
 * every roll adds its total (V1 behaviour). Without a DC on a method whose
 * roll can bring its own DC (`dcFromRoll`, e.g. a tool activity), both: the
 * roll's DC decides when there is one, the total is added when there isn't.
 */
export function defaultResultTable(
    hasDc: boolean,
    newId: IdGenerator,
    dcFromRoll = false,
): ResultTable {
    const meetDc = (): ResultBand => ({
        id: newId(),
        label: "",
        when: [{ on: "MARGIN", op: "gte", value: 0 }],
        effect: { delta: { kind: "STATIC", value: 1 } },
        countsAs: "SUCCESS",
    });
    const addTotal = (): ResultBand => ({
        id: newId(),
        label: "",
        when: [],
        effect: { delta: { kind: "FORMULA", formula: "@total" } },
        countsAs: "SUCCESS",
    });
    if (hasDc) return { bands: [meetDc(), otherwiseBand(newId)] };
    if (!dcFromRoll) return { bands: [addTotal()] };
    return {
        bands: [
            meetDc(),
            {
                id: newId(),
                label: "",
                when: [{ on: "MARGIN", op: "lt", value: 0 }],
                effect: { delta: { kind: "STATIC", value: 0 } },
                countsAs: "FAILURE",
            },
            addTotal(),
        ],
    };
}

/**
 * Whether a method's roll can bring its own DC (a tool activity's), used
 * when the method sets none.
 */
export function dcFromRoll(kind: MethodKind): boolean {
    return kind === "TOOL";
}

/** Whether `table` is one of the default tables, ignoring band ids. */
export function isDefaultResultTable(table: ResultTable): boolean {
    const shape = (t: ResultTable) =>
        JSON.stringify(t.bands.map(({ id: _id, ...band }) => band));
    const noId = () => "";
    const current = shape(table);
    return [
        defaultResultTable(true, noId),
        defaultResultTable(false, noId),
        defaultResultTable(false, noId, true),
    ].some((candidate) => shape(candidate) === current);
}

/**
 * The default table (see `defaultResultTable`) in place of `previous`, the
 * default table for another DC or method kind. Bands keep `previous`'s ids
 * where they play the same part (the same band, else one that counts the
 * same way), so usage rules that count them and past results still match.
 * `spare`: bands an earlier swap left out (see `setAsideBands`), whose ids
 * are used next (so clearing the DC and typing it again gives every band its
 * id back). A spare band may name an id `previous` gives another part (a
 * looser match took it): the band of its own part gets it back first.
 */
export function swapDefaultResultTable(
    previous: ResultTable,
    hasDc: boolean,
    newId: IdGenerator,
    dcFromRoll = false,
    spare: readonly ResultBand[] = [],
): ResultTable {
    const next = defaultResultTable(hasDc, () => "", dcFromRoll);
    const known = [...previous.bands, ...spare];
    const used = new Set<Id>();
    const take = (matches: (band: ResultBand) => boolean): Id | null => {
        const found = known.find((old) => !used.has(old.id) && matches(old));
        if (!found) return null;
        used.add(found.id);
        return found.id;
    };
    // The same bands first, so a looser match can't take their ids.
    const same = next.bands.map((band) =>
        take((old) => bandShape(old) === bandShape(band)),
    );
    return {
        bands: next.bands.map((band, i) => ({
            ...band,
            id:
                same[i] ??
                take((old) => old.countsAs === band.countsAs) ??
                newId(),
        })),
    };
}

/** A band without its id, to compare what bands do. */
const bandShape = ({ id: _id, ...band }: ResultBand) => JSON.stringify(band);

const bandsOf = (method: MethodData): ResultBand[] =>
    "results" in method && method.results ? method.results.bands : [];

/**
 * The bands to pass as `spare` to the next swap (`swapDefaultResultTable`,
 * `changeMethodKind`) after one changed `before` into `after`: those of
 * `before` and of the earlier `setAside` that `after` doesn't have. A band
 * whose id `after` gives another part stays, so its own part gets it back.
 */
export function setAsideBands(
    before: MethodData,
    after: MethodData,
    setAside: readonly ResultBand[],
): ResultBand[] {
    const key = (band: ResultBand) =>
        JSON.stringify([band.id, bandShape(band)]);
    const seen = new Set(bandsOf(after).map(key));
    return [...bandsOf(before), ...setAside].filter((band) => {
        const id = key(band);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

export const isOtherwise = (band: ResultBand) => band.when.length === 0;

/** The last band must be unconditional; append one if it isn't. */
export function ensureOtherwise(
    table: ResultTable,
    newId: IdGenerator,
): ResultTable {
    const last = table.bands.at(-1);
    if (last && isOtherwise(last)) return table;
    return { bands: [...table.bands, otherwiseBand(newId)] };
}

/**
 * Insert a band above/below `index`. Nothing goes below the final
 * "otherwise" row: "below" the last band inserts just above it.
 */
export function insertBand(
    table: ResultTable,
    index: number,
    where: "above" | "below",
    band: ResultBand,
): ResultTable {
    const bands = [...table.bands];
    let at = where === "above" ? index : index + 1;
    const lastIndex = bands.length - 1;
    if (at > lastIndex && bands[lastIndex] && isOtherwise(bands[lastIndex]))
        at = lastIndex;
    bands.splice(Math.max(0, at), 0, band);
    return { bands };
}

/** A new conditional band relative to the DC (or total without one). */
export function newConditionalBand(
    newId: IdGenerator,
    hasDc: boolean,
    value = 0,
): ResultBand {
    const condition: BandCondition = hasDc
        ? { on: "MARGIN", op: "gte", value }
        : { on: "TOTAL", op: "gte", value };
    return {
        id: newId(),
        label: "",
        when: [condition],
        effect: { delta: { kind: "STATIC", value: 1 } },
        countsAs: "SUCCESS",
    };
}

/** Move a band up/down. The final "otherwise" row stays last. */
export function moveBand(
    table: ResultTable,
    index: number,
    direction: -1 | 1,
): ResultTable {
    const bands = [...table.bands];
    const target = index + direction;
    const lastIsOtherwise = isOtherwise(bands.at(-1)!);
    const maxMovable = lastIsOtherwise ? bands.length - 2 : bands.length - 1;
    if (index > maxMovable || target < 0 || target > maxMovable) return table;
    [bands[index], bands[target]] = [bands[target]!, bands[index]!];
    return { bands };
}

/** Remove a band. The final "otherwise" row can't be removed. */
export function removeBand(table: ResultTable, index: number): ResultTable {
    const isLast = index === table.bands.length - 1;
    if (isLast && isOtherwise(table.bands[index]!)) return table;
    return { bands: table.bands.filter((_, i) => i !== index) };
}

export function updateBand(
    table: ResultTable,
    index: number,
    patch: Partial<ResultBand>,
): ResultTable {
    return {
        bands: table.bands.map((band, i) =>
            i === index ? { ...band, ...patch } : band,
        ),
    };
}

/** Human-readable threshold for the editor ladder, e.g. "15+" for MARGIN gte 5 at DC 10. */
export function describeCondition(
    condition: BandCondition,
    dc: number | null,
    t: Translate,
): string {
    const symbol = { lt: "<", lte: "≤", eq: "=", gte: "≥", gt: ">" }[
        condition.op
    ];
    switch (condition.on) {
        case "NATURAL":
            return t("downtime-dnd5e.Band.Condition.Natural", {
                op: symbol,
                value: condition.value,
            });
        case "TOTAL":
            return t("downtime-dnd5e.Band.Condition.Total", {
                op: symbol,
                value: condition.value,
            });
        case "MARGIN": {
            const margin = t(
                condition.value >= 0
                    ? "downtime-dnd5e.Band.Condition.DcPlus"
                    : "downtime-dnd5e.Band.Condition.DcMinus",
                { value: Math.abs(condition.value) },
            );
            return dc === null
                ? t("downtime-dnd5e.Band.Condition.Margin", {
                      op: symbol,
                      margin,
                  })
                : t("downtime-dnd5e.Band.Condition.MarginAt", {
                      op: symbol,
                      margin,
                      total: dc + condition.value,
                  });
        }
    }
}

// ── Methods ──────────────────────────────────────────────────────────────────

export const METHOD_KIND_LABELS: Record<MethodKind, I18nKey> = {
    ABILITY: "downtime-dnd5e.MethodKind.ABILITY",
    SKILL: "downtime-dnd5e.MethodKind.SKILL",
    TOOL: "downtime-dnd5e.MethodKind.TOOL",
    FIXED: "downtime-dnd5e.MethodKind.FIXED",
    MANUAL: "downtime-dnd5e.MethodKind.MANUAL",
    MACRO: "downtime-dnd5e.MethodKind.MACRO",
};

export function defaultMethod(
    kind: MethodKind,
    newId: IdGenerator,
    t: Translate,
): MethodData {
    const base = {
        id: newId(),
        name: t(METHOD_KIND_LABELS[kind]),
        description: "",
        img: null,
        hidden: false,
        requirements: [],
        usage: null,
    };
    switch (kind) {
        case "ABILITY":
            return {
                ...base,
                kind,
                ability: "str" as never,
                dc: 10,
                results: defaultResultTable(true, newId),
            };
        case "SKILL":
            return {
                ...base,
                kind,
                skill: "ath" as never,
                dc: 10,
                results: defaultResultTable(true, newId),
            };
        case "TOOL":
            return {
                ...base,
                kind,
                tool: "",
                fallback: null,
                dc: 10,
                results: defaultResultTable(true, newId),
            };
        case "FIXED":
            return {
                ...base,
                kind,
                effect: { delta: { kind: "STATIC", value: 1 } },
                countsAs: "SUCCESS",
            };
        case "MANUAL":
            return { ...base, kind, gmOnly: true };
        case "MACRO":
            return {
                ...base,
                kind,
                macroUuid: "",
                macroName: null,
                results: null,
            };
    }
}

/**
 * Change a method's kind, keeping the shared fields (name, description,
 * requirements, usage) and the DC/results where both kinds have them.
 * Usage steps the new kind can't have (a different results table on a
 * fixed amount, say) become the new kind's equivalent. A default results
 * table becomes the new kind's, its bands keeping their ids (`spare` as for
 * `swapDefaultResultTable`, also for a kind without a table and back).
 */
export function changeMethodKind(
    method: MethodData,
    kind: MethodKind,
    newId: IdGenerator,
    t: Translate,
    spare: readonly ResultBand[] = [],
): MethodData {
    if (method.kind === kind) return method;
    const fresh = defaultMethod(kind, newId, t);
    const shared = {
        id: method.id,
        name: method.name,
        description: method.description,
        img: method.img,
        hidden: method.hidden,
        requirements: method.requirements,
        usage: method.usage,
    };
    // A tool's roll can bring its own DC, so its default table differs.
    const keptResults = (dc: number | null, results: ResultTable) =>
        isDefaultResultTable(results)
            ? swapDefaultResultTable(
                  results,
                  dc !== null,
                  newId,
                  dcFromRoll(kind),
                  spare,
              )
            : results;
    const checkKinds = ["ABILITY", "SKILL", "TOOL"];
    const changed =
        checkKinds.includes(kind) &&
        checkKinds.includes(method.kind) &&
        "dc" in method &&
        "dc" in fresh
            ? ({
                  ...fresh,
                  ...shared,
                  dc: method.dc,
                  results: keptResults(
                      method.dc,
                      (method as { results: ResultTable }).results,
                  ),
              } as MethodData)
            : ({
                  ...fresh,
                  ...shared,
                  // The new kind's default table: its bands get back the ids
                  // they had before (a macro's default table, `spare`).
                  ...("dc" in fresh
                      ? {
                            results: swapDefaultResultTable(
                                "results" in method &&
                                    method.results &&
                                    isDefaultResultTable(method.results)
                                    ? method.results
                                    : { bands: [] },
                                fresh.dc !== null,
                                newId,
                                dcFromRoll(kind),
                                spare,
                            ),
                        }
                      : {}),
              } as MethodData);
    return { ...changed, usage: fitUsage(changed, newId) } as MethodData;
}

/** The method's usage rule with every step made valid for its kind. */
function fitUsage(method: MethodData, newId: IdGenerator): UsageRule | null {
    if (!method.usage) return null;
    const allowed = tierKindsFor(method.kind);
    // RESULTS and EFFECT are the same idea ("a different outcome") for different kinds.
    const alternative = allowed.includes("RESULTS")
        ? "RESULTS"
        : allowed.includes("EFFECT")
          ? "EFFECT"
          : "NORMAL";
    return {
        ...method.usage,
        tiers: method.usage.tiers.map((tier) =>
            allowed.includes(tier.kind)
                ? tier
                : defaultTier(alternative, tier.from, method, newId),
        ),
    };
}

/**
 * What stops a method from being saved (the normaliser would set it aside),
 * as messages for the editor. Empty when it's fine.
 */
export function methodProblems(method: MethodData, t: Translate): string[] {
    const problems: string[] = [];
    if (method.kind === "TOOL" && !method.tool)
        problems.push(t("downtime-dnd5e.MethodEditor.Problem.ChooseTool"));
    if (method.kind === "MACRO" && !method.macroUuid && !method.macroName)
        problems.push(t("downtime-dnd5e.MethodEditor.Problem.ChooseMacro"));
    const tables = [
        "results" in method ? method.results : null,
        ...(method.usage?.tiers ?? []).map((tier) =>
            tier.kind === "RESULTS" ? tier.results : null,
        ),
    ];
    const deltas: DeltaSpec[] = [
        ...tables.flatMap((table) =>
            (table?.bands ?? []).map((band) => band.effect.delta),
        ),
        ...(method.kind === "FIXED" ? [method.effect.delta] : []),
        ...(method.usage?.tiers ?? []).flatMap((tier) =>
            tier.kind === "EFFECT" ? [tier.effect.delta] : [],
        ),
    ];
    if (
        deltas.some(
            (delta) => delta.kind === "FORMULA" && !delta.formula.trim(),
        )
    )
        problems.push(t("downtime-dnd5e.MethodEditor.Problem.EmptyFormula"));
    const allowed = tierKindsFor(method.kind);
    for (const tier of method.usage?.tiers ?? [])
        if (!allowed.includes(tier.kind))
            problems.push(
                t("downtime-dnd5e.MethodEditor.Problem.UsageStepKind", {
                    from: tier.from,
                }),
            );
    return problems;
}

// ── Presets (UI-only quick starts) ───────────────────────────────────────────

export type PresetId = "goal" | "goal-lock" | "open-ended" | "repeating";

export const PRESETS: { id: PresetId; label: I18nKey; hint: I18nKey }[] = [
    {
        id: "goal",
        label: "downtime-dnd5e.Preset.Goal",
        hint: "downtime-dnd5e.Preset.GoalHint",
    },
    {
        id: "goal-lock",
        label: "downtime-dnd5e.Preset.GoalLock",
        hint: "downtime-dnd5e.Preset.GoalLockHint",
    },
    {
        id: "open-ended",
        label: "downtime-dnd5e.Preset.OpenEnded",
        hint: "downtime-dnd5e.Preset.OpenEndedHint",
    },
    {
        id: "repeating",
        label: "downtime-dnd5e.Preset.Repeating",
        hint: "downtime-dnd5e.Preset.RepeatingHint",
    },
];

/** Batch size of a draft's repeating ("every N") milestone, if it has one. */
export function repeatingMilestoneSize(
    milestones: readonly MilestoneData[],
): number | null {
    return milestones.find((m) => m.match === "EVERY")?.at ?? null;
}

export function createFromPreset(
    preset: PresetId,
    options: { name: string; target: number; categoryId?: Id | null },
    newId: IdGenerator,
    t: Translate,
): TrackedItemData {
    const base: TrackedItemData = {
        schemaVersion: SCHEMA_VERSION,
        id: newId(),
        name: options.name,
        img: "icons/svg/book.svg",
        description: "",
        categoryId: options.categoryId ?? null,
        hidden: false,
        preset,
        progress: { target: options.target, min: 0, max: options.target },
        requirements: [],
        approval: "WORLD_DEFAULT",
        methods: [defaultMethod("SKILL", newId, t)],
        milestones: [],
        history: [],
        quarantine: [],
    };
    if (preset === "repeating") {
        // Total progress keeps counting; a milestone fires for every `target` (batch size).
        return {
            ...base,
            progress: { target: null, min: 0, max: null },
            methods: [
                defaultMethod("FIXED", newId, t),
                {
                    ...(defaultMethod("MANUAL", newId, t) as ManualMethodData),
                    gmOnly: false,
                },
            ],
            milestones: [
                {
                    id: newId(),
                    label: t("downtime-dnd5e.Preset.BatchComplete"),
                    at: Math.max(1, options.target),
                    match: "EVERY",
                    maxTimes: null,
                    revertWithCause: true,
                    actions: [
                        {
                            id: newId(),
                            kind: "ANNOUNCE",
                            message: null,
                            audience: "WORLD_DEFAULT",
                        },
                    ],
                },
            ],
        };
    }
    if (preset === "open-ended") {
        return {
            ...base,
            progress: { target: null, min: 0, max: null },
            methods: [defaultMethod("FIXED", newId, t)],
        };
    }
    return {
        ...base,
        milestones: [
            {
                id: newId(),
                label: "",
                at: options.target,
                match: "CROSS",
                maxTimes: 1,
                revertWithCause: true,
                actions: [
                    { id: newId(), kind: "COMPLETE" },
                    ...(preset === "goal-lock"
                        ? [{ id: newId(), kind: "LOCK" as const }]
                        : []),
                    {
                        id: newId(),
                        kind: "ANNOUNCE",
                        message: null,
                        audience: "WORLD_DEFAULT",
                    },
                ],
            },
        ],
    };
}

// ── Categories ───────────────────────────────────────────────────────────────

export interface CategoryGroup<T> {
    category: CategoryData | null;
    items: T[];
}

/**
 * Group items by category, in category order, with uncategorised items last.
 * Items pointing at a missing category count as uncategorised.
 */
export function groupByCategory<T extends { categoryId: Id | null }>(
    items: readonly T[],
    categories: readonly CategoryData[],
): CategoryGroup<T>[] {
    const known = new Set(categories.map((c) => c.id));
    const groups: CategoryGroup<T>[] = categories.map((category) => ({
        category,
        items: items.filter((item) => item.categoryId === category.id),
    }));
    const uncategorised = items.filter(
        (item) => item.categoryId === null || !known.has(item.categoryId),
    );
    groups.push({ category: null, items: uncategorised });
    return groups;
}

/**
 * What saving the categories editor stores: its edits since it opened
 * (`original` → `edited`: categories added, removed, changed, reordered)
 * applied to the categories stored now (`current`), so what was added,
 * changed or removed elsewhere meanwhile isn't undone. The order is the
 * editor's if it moved any, else the stored one; categories only one side
 * has go after the one they follow on that side.
 */
export function mergeCategories(
    original: readonly CategoryData[],
    edited: readonly CategoryData[],
    current: readonly CategoryData[],
): CategoryData[] {
    const opened = new Map(original.map((c) => [c.id, c]));
    const mine = new Map(edited.map((c) => [c.id, c]));
    const merged = new Map<Id, CategoryData>();
    for (const category of current) {
        const was = opened.get(category.id);
        const now = mine.get(category.id);
        if (!was) merged.set(category.id, category);
        // Changed here wins; removed here goes.
        else if (now)
            merged.set(category.id, sameData(now, was) ? category : now);
    }
    for (const category of edited)
        if (!opened.has(category.id)) merged.set(category.id, category);

    const sharedOrder = (list: readonly CategoryData[]) =>
        list
            .filter((c) => opened.has(c.id) && mine.has(c.id))
            .map((c) => c.id)
            .join("\u0000");
    const [base, other] =
        sharedOrder(original) === sharedOrder(edited)
            ? [current, edited]
            : [edited, current];
    const order = base.map((c) => c.id).filter((id) => merged.has(id));
    other.forEach((category, index) => {
        if (!merged.has(category.id) || order.includes(category.id)) return;
        const follows = other
            .slice(0, index)
            .findLast((c) => order.includes(c.id));
        order.splice(
            follows ? order.indexOf(follows.id) + 1 : 0,
            0,
            category.id,
        );
    });
    return order.map((id) => merged.get(id)!);
}

/**
 * Keep "completes at the target" milestones in step when the target changes:
 * milestones that sat exactly on the old target and complete the item move to
 * the new target, and so does a maximum that sat on it (otherwise a raised
 * target could never be reached). Other milestones are left alone.
 */
export function syncCompletionMilestones(
    item: TrackedItemData,
    oldTarget: number | null,
): TrackedItemData {
    const newTarget = item.progress.target;
    if (oldTarget === null || newTarget === null || oldTarget === newTarget)
        return item;
    return {
        ...item,
        progress:
            item.progress.max === oldTarget
                ? { ...item.progress, max: newTarget }
                : item.progress,
        milestones: item.milestones.map((milestone) =>
            milestone.at === oldTarget &&
            milestone.actions.some((action) => action.kind === "COMPLETE")
                ? { ...milestone, at: newTarget }
                : milestone,
        ),
    };
}

/** An item field an editor saves: all but identity, history and quarantine. */
export type EditableField = keyof ItemChanges;

const NOT_EDITABLE: ReadonlySet<string> = new Set([
    "id",
    "schemaVersion",
    "history",
    "quarantine",
]);

/**
 * Fields saved as one: the target and the milestones placed on it (the
 * editor moves completion milestones with the target), so saving over a
 * change made elsewhere can't keep one side's target with the other's
 * milestones.
 */
const SAVED_TOGETHER: readonly (readonly string[])[] = [
    ["progress", "milestones"],
];

/**
 * What saving an item editor sends: the fields of `edited` that differ from
 * `original` (the item as the editor opened it), so a change made elsewhere
 * meanwhile (a method moved out, a new category) isn't put back. Fields
 * saved together (`SAVED_TOGETHER`) are all sent once one is and another
 * changed elsewhere. `conflicts` are the sent fields that `current` (the item
 * as stored now) has also changed, to something else: saving would
 * overwrite that change.
 */
export function editorChanges(
    original: TrackedItemData,
    edited: TrackedItemData,
    current: TrackedItemData | null,
): { changes: ItemChanges; conflicts: EditableField[] } {
    const before = original as unknown as Record<string, unknown>;
    const after = edited as unknown as Record<string, unknown>;
    const now = current as unknown as Record<string, unknown> | null;
    const fields = Object.keys(after).filter(
        (field) => !NOT_EDITABLE.has(field),
    );
    const sent = new Set(
        fields.filter((field) => !sameData(after[field], before[field])),
    );
    const changedElsewhere = (field: string) =>
        now !== null && !sameRead(now[field], before[field]);
    for (const group of SAVED_TOGETHER)
        if (
            group.some((field) => sent.has(field)) &&
            group.some(changedElsewhere)
        )
            for (const field of group) sent.add(field);
    const changes: Record<string, unknown> = {};
    const conflicts: EditableField[] = [];
    for (const field of fields) {
        if (!sent.has(field)) continue;
        changes[field] = after[field];
        if (changedElsewhere(field) && !sameRead(now![field], after[field]))
            conflicts.push(field as EditableField);
    }
    return { changes: changes as ItemChanges, conflicts };
}

/**
 * Deep equality of plain data (objects, arrays, primitives), in any key
 * order. `sameId` compares the values of `id` keys.
 */
function sameData(
    a: unknown,
    b: unknown,
    sameId: (a: unknown, b: unknown) => boolean = (x, y) => x === y,
): boolean {
    if (a === b) return true;
    if (Array.isArray(a) || Array.isArray(b))
        return (
            Array.isArray(a) &&
            Array.isArray(b) &&
            a.length === b.length &&
            a.every((value, i) => sameData(value, b[i], sameId))
        );
    if (!isRecord(a) || !isRecord(b)) return false;
    const keys = (o: Record<string, unknown>) =>
        Object.keys(o).filter((key) => o[key] !== undefined);
    const aKeys = keys(a);
    return (
        aKeys.length === keys(b).length &&
        aKeys.every((key) =>
            key === "id"
                ? sameId(a[key], b[key])
                : sameData(a[key], b[key], sameId),
        )
    );
}

/**
 * Whether `a` and `b`, each from a read of the store, are the same stored
 * data. A record stored without an id gets a new one on every read, so ids
 * may differ where neither read has the other's id anywhere (one for one).
 */
function sameRead(a: unknown, b: unknown): boolean {
    if (sameData(a, b)) return true;
    const aIds = idsWithin(a);
    const bIds = idsWithin(b);
    const renamed = new Map<unknown, unknown>();
    const renamedTo = new Set<unknown>();
    return sameData(a, b, (x, y) => {
        if (x === y) return true;
        if (renamed.has(x)) return renamed.get(x) === y;
        if (renamedTo.has(y) || bIds.has(x) || aIds.has(y)) return false;
        renamed.set(x, y);
        renamedTo.add(y);
        return true;
    });
}

/** The values of every `id` key within `value`. */
function idsWithin(value: unknown, into = new Set<unknown>()): Set<unknown> {
    if (Array.isArray(value)) for (const v of value) idsWithin(v, into);
    else if (isRecord(value))
        for (const [key, v] of Object.entries(value))
            if (key === "id") into.add(v);
            else idsWithin(v, into);
    return into;
}

// ── Usage rules ──────────────────────────────────────────────────────────────

/** A usage rule that limits a method to `limit` uses per character. */
export function defaultUsageRule(limit = 3): UsageRule {
    return {
        count: { kind: "ATTEMPTS" },
        per: "ACTOR",
        tiers: [{ from: limit, kind: "DISABLE", hint: null }],
    };
}

/** A new tier of the given kind. RESULTS/EFFECT start from the method's current effect. */
export function defaultTier(
    kind: UsageTier["kind"],
    from: number,
    method: MethodData,
    newId: IdGenerator,
): UsageTier {
    switch (kind) {
        case "NORMAL":
        case "HIDE":
            return { from, kind };
        case "DISABLE":
            return { from, kind, hint: null };
        case "RESULTS": {
            const results =
                "results" in method && method.results
                    ? structuredClone(method.results)
                    : defaultResultTable(
                          "dc" in method && method.dc !== null,
                          newId,
                      );
            return { from, kind, results };
        }
        case "EFFECT":
            return {
                from,
                kind,
                effect:
                    method.kind === "FIXED"
                        ? structuredClone(method.effect)
                        : { delta: { kind: "STATIC", value: 1 } },
            };
    }
}

/** Tier kinds that make sense for a method kind. */
export function tierKindsFor(kind: MethodKind): UsageTier["kind"][] {
    if (kind === "FIXED") return ["NORMAL", "EFFECT", "DISABLE", "HIDE"];
    if (kind === "MANUAL") return ["NORMAL", "DISABLE", "HIDE"];
    return ["NORMAL", "RESULTS", "DISABLE", "HIDE"];
}

export function sortTiers(rule: UsageRule): UsageRule {
    return { ...rule, tiers: rule.tiers.toSorted((a, b) => a.from - b.from) };
}

// ── Milestones and actions ───────────────────────────────────────────────────

export function defaultMilestone(
    newId: IdGenerator,
    at: number,
): MilestoneData {
    return {
        id: newId(),
        label: "",
        at,
        match: "CROSS",
        maxTimes: 1,
        revertWithCause: true,
        actions: [],
    };
}

export const ACTION_KIND_LABELS: Record<MilestoneAction["kind"], I18nKey> = {
    COMPLETE: "downtime-dnd5e.ActionKind.COMPLETE",
    LOCK: "downtime-dnd5e.ActionKind.LOCK",
    ANNOUNCE: "downtime-dnd5e.ActionKind.ANNOUNCE",
    GRANT_ITEM: "downtime-dnd5e.ActionKind.GRANT_ITEM",
    APPLY_EFFECT: "downtime-dnd5e.ActionKind.APPLY_EFFECT",
    ADD_TRACKED_ITEM: "downtime-dnd5e.ActionKind.ADD_TRACKED_ITEM",
    ADJUST_PROGRESS: "downtime-dnd5e.ActionKind.ADJUST_PROGRESS",
    MACRO: "downtime-dnd5e.ActionKind.MACRO",
};

export function defaultAction(
    kind: MilestoneAction["kind"],
    newId: IdGenerator,
    t: Translate,
): MilestoneAction {
    const id = newId();
    switch (kind) {
        case "COMPLETE":
        case "LOCK":
            return { id, kind };
        case "ANNOUNCE":
            return { id, kind, message: null, audience: "WORLD_DEFAULT" };
        case "GRANT_ITEM":
            return {
                id,
                kind,
                sourceUuid: "",
                quantity: 1,
                recipient: { type: "TRIGGERING_ACTOR" },
            };
        case "APPLY_EFFECT":
            return {
                id,
                kind,
                sourceUuid: "",
                recipient: { type: "TRIGGERING_ACTOR" },
            };
        case "ADD_TRACKED_ITEM":
            return {
                id,
                kind,
                template: templateFrom(
                    createFromPreset(
                        "goal",
                        {
                            name: t("downtime-dnd5e.Preset.NextStep"),
                            target: 10,
                        },
                        newId,
                        t,
                    ),
                ),
                store: "SAME",
                recipient: null,
            };
        case "ADJUST_PROGRESS":
            return { id, kind, ref: { kind: "SELF" }, delta: 1 };
        case "MACRO":
            return { id, kind, macroUuid: "", undoMacroUuid: null };
    }
}

/**
 * An ADD_TRACKED_ITEM template copied from an item (no identity or
 * history, nor the action that added the item: a copy wasn't added by it).
 */
export function templateFrom(item: TrackedItemData): TrackedItemTemplate {
    const {
        id: _id,
        history: _history,
        quarantine: _quarantine,
        schemaVersion: _schemaVersion,
        createdBy: _createdBy,
        ...template
    } = structuredClone(item);
    return template;
}

/**
 * Data for a fresh copy of an item in the same store: same configuration,
 * no history or progress, a new id (assigned on create). This is how a world
 * downtime becomes a personal one.
 */
export function duplicateData(
    item: TrackedItemData,
    t: Translate,
): TrackedItemTemplate {
    return {
        ...templateFrom(item),
        name: t("downtime-dnd5e.ItemRow.DuplicateName", { name: item.name }),
    };
}

export function defaultRecipient(type: Recipient["type"]): Recipient {
    switch (type) {
        case "TRIGGERING_ACTOR":
        case "OWNING_ACTOR":
            return { type };
        case "ACTOR":
            return { type, actorUuids: [], selection: "AUTO" };
        case "CONTRIBUTORS":
            return {
                type,
                filter: {
                    window: "ALL_TIME",
                    minNet: null,
                    minAttempts: 1,
                    methodIds: [],
                },
                selection: "AUTO",
            };
    }
}

/**
 * Milestones with a removed method taken out of every "contributed via"
 * filter that names other methods too, so the filter doesn't go on matching
 * that method's past uses. A filter naming only that method keeps it (it then
 * matches its past uses only): an empty one would match every method.
 */
export function withoutMethodReferences(
    milestones: readonly MilestoneData[],
    methodId: Id,
): MilestoneData[] {
    const fix = <R extends Recipient | null>(recipient: R): R => {
        if (recipient?.type !== "CONTRIBUTORS") return recipient;
        const methodIds = recipient.filter.methodIds.filter(
            (id) => id !== methodId,
        );
        return methodIds.length === recipient.filter.methodIds.length ||
            methodIds.length === 0
            ? recipient
            : ({
                  ...recipient,
                  filter: { ...recipient.filter, methodIds },
              } as R);
    };
    return milestones.map((milestone) => ({
        ...milestone,
        actions: milestone.actions.map((action) =>
            isOneOf(action, "kind", [
                "GRANT_ITEM",
                "APPLY_EFFECT",
                "ADD_TRACKED_ITEM",
            ])
                ? ({
                      ...action,
                      recipient: fix(action.recipient),
                  } as typeof action)
                : action,
        ),
    }));
}

// ── Drag and drop ────────────────────────────────────────────────────────────

/**
 * Move (or copy) a method to `index` in another item, or within the same
 * one. Copies get a new id; a moved method keeps its id unless the target
 * already has one. Returns the updated items (`source` is the same object as
 * `target` when moving within one item).
 */
export function moveMethod(
    source: TrackedItemData,
    target: TrackedItemData,
    methodId: Id,
    index: number,
    copy: boolean,
    newId: IdGenerator,
): { source: TrackedItemData; target: TrackedItemData } {
    const method = source.methods.find((m) => m.id === methodId);
    if (!method) return { source, target };
    const sameItem = source.id === target.id;
    const taken = new Set(target.methods.map((m) => m.id));
    const moved = structuredClone(method);
    if (copy || (!sameItem && taken.has(moved.id))) {
        do moved.id = newId();
        while (taken.has(moved.id));
    }
    // Requirement ids stay unique in the target item (macro requirement
    // results are keyed by them): copies get new ones, and so does a moved
    // requirement whose id is taken there. Nothing else refers to them.
    const requirementIds = new Set(
        [
            ...target.requirements,
            ...target.methods
                .filter((m) => copy || !sameItem || m.id !== methodId)
                .flatMap((m) => m.requirements),
        ].map((r) => r.id),
    );
    for (const requirement of moved.requirements) {
        if (copy || requirementIds.has(requirement.id)) {
            do requirement.id = newId();
            while (requirementIds.has(requirement.id));
        }
        requirementIds.add(requirement.id);
    }
    const remaining = (item: TrackedItemData) =>
        copy ? item.methods : item.methods.filter((m) => m.id !== methodId);

    if (sameItem) {
        const list = [...remaining(source)];
        // `index` counts positions in the list as shown, with the method still in it.
        const from = source.methods.findIndex((m) => m.id === methodId);
        const at = !copy && from < index ? index - 1 : index;
        list.splice(Math.max(0, Math.min(at, list.length)), 0, moved);
        const updated = { ...source, methods: list };
        return { source: updated, target: updated };
    }
    const list = [...target.methods];
    list.splice(Math.max(0, Math.min(index, list.length)), 0, moved);
    return {
        source: { ...source, methods: remaining(source) },
        target: { ...target, methods: list },
    };
}

/** `order` with `itemId` moved to just before `beforeId` (null: the end). */
export function placeInOrder(
    order: readonly Id[],
    itemId: Id,
    beforeId: Id | null,
): Id[] {
    const rest = order.filter((id) => id !== itemId);
    const at = beforeId === null ? -1 : rest.indexOf(beforeId);
    if (at < 0) return [...rest, itemId];
    return [...rest.slice(0, at), itemId, ...rest.slice(at)];
}

/**
 * What the GM typed into the progress bar: `+5` / `-5` change progress by
 * that much, a plain number sets it, and `=` sets it to a signed number
 * (`=-3`). null when it isn't a number.
 */
export function parseProgressInput(
    text: string,
): { kind: "adjust"; delta: number } | { kind: "set"; value: number } | null {
    const trimmed = text.trim().replace(/\s+/g, "").replaceAll("−", "-");
    const absolute = trimmed.startsWith("=");
    const number = absolute ? trimmed.slice(1) : trimmed;
    if (!/^[+-]?\d+(\.\d+)?$/.test(number)) return null;
    // `+ 0` turns -0 into 0.
    const n = Number(number) + 0;
    if (!Number.isFinite(n)) return null;
    return !absolute && /^[+-]/.test(number)
        ? { kind: "adjust", delta: n }
        : { kind: "set", value: n };
}
