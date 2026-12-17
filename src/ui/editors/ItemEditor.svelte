<script lang="ts">
    import { localize, localizeText } from "../../foundry/i18n";
    import type { CoreI18nKey, I18nKey, LocalizedText } from "../../types/i18n";
    import { copyToClipboard, escapeHTML, randomId } from "../../foundry/utils";
    import { pickImage as openImagePicker } from "../../foundry/applications";
    import { notifyInfo } from "../../foundry/notifications";
    import { getSetting } from "../../foundry/settings";
    import { tick, untrack } from "svelte";
    import type { TrackedItem } from "../../domain/TrackedItem";
    import {
        createFromPreset,
        defaultMethod,
        editorChanges,
        methodProblems,
        syncCompletionMilestones,
        withoutMethodReferences,
        METHOD_KIND_LABELS,
        type EditableField,
    } from "../../model/authoring/editing";
    import {
        batchSize,
        isShapeMilestone,
        itemShape,
        locksWhenDone,
        withBatchSize,
        withLockWhenDone,
        withShape,
        ITEM_SHAPES,
        type ItemShape,
    } from "../../model/authoring/shape";
    import { confirm } from "../../foundry/dialogs";
    import {
        applyPreset,
        DEFAULT_ITEM_IMG,
        DEFAULT_ITEM_NAME,
        STARTERS,
        type StarterId,
    } from "../../model/authoring/starters";
    import {
        actionProblems,
        catchUpOnEdit,
        milestoneProblems,
        waitingOnEdit,
    } from "../../model/rules/milestones";
    import { clampProgress } from "../../model/rules/progress";
    import { requirementProblems } from "../../model/rules/requirements";
    import type {
        MethodData,
        MethodKind,
        MilestoneData,
        Requirement,
        StoreRef,
        TrackedItemData,
    } from "../../types/data";
    import { WORLD_STORE } from "../../model/storage/stores";
    import {
        getCategoriesSync,
        getTrackedItemsSync,
        v3Api,
    } from "../../runtime/api";
    import RequirementsEditor from "./RequirementsEditor.svelte";
    import MilestonesEditor from "./MilestonesEditor.svelte";
    import MethodEditor from "./MethodEditor.svelte";
    import EditorSection from "./EditorSection.svelte";
    import RichTextEditor from "../RichTextEditor.svelte";
    import { METHOD_ICONS } from "../describe";
    import { parseFinite } from "../../lib/values";

    type Props = {
        /** The item being edited, or null to create a new one in `store`. */
        item: TrackedItem | null;
        store: StoreRef;
        /** New items: the category to put them in. */
        categoryId?: string | null;
        sheet: { close(): Promise<unknown> };
    };

    const {
        item,
        store: storeProp,
        categoryId = null,
        sheet,
    }: Props = $props();

    const creating = untrack(() => item === null);
    const store = untrack(() => item?.store ?? storeProp);
    // The editor works on a snapshot taken when it opens. New items start as
    // a goal with no methods: the page offers the kinds to pick from.
    const original = untrack(
        (): TrackedItemData =>
            item?.toJSON() ?? {
                ...createFromPreset(
                    "goal",
                    {
                        name: localize(DEFAULT_ITEM_NAME),
                        target: getSetting("totalToComplete"),
                        categoryId,
                    },
                    randomId,
                    localize,
                ),
                methods: [],
                preset: null,
            },
    );
    let draft = $state<TrackedItemData>(structuredClone(original));
    /** Target the completion milestones were built for (moves with the target). */
    let baselineTarget = $state(original.progress.target);
    let saving = $state(false);
    let error = $state<string | null>(null);

    /** How often the saved item's milestones have fired and methods been used, for warnings. */
    const fired = untrack(() => item?.state.milestoneFires ?? {});
    const uses = untrack(() => {
        const counts: Record<string, number> = {};
        for (const event of item?.state.effectiveEvents ?? [])
            if (event.kind === "METHOD")
                counts[event.methodId] = (counts[event.methodId] ?? 0) + 1;
        return counts;
    });
    /** The saved item's progress, for what saving fires. */
    const saved = untrack(() =>
        item
            ? {
                  value: item.state.value,
                  rawValue: item.state.rawValue,
                  completed: item.state.completed,
              }
            : null,
    );
    /**
     * What saving does to milestones moved or added at or below progress,
     * as the command saving the edit decides: "mark complete" ones fire, so
     * the item completes (a target lowered to or below progress takes one
     * with it); others wait for progress to cross them.
     */
    const onSave = $derived.by(() => {
        if (!saved) return null;
        const edited = syncCompletionMilestones(
            $state.snapshot(draft) as TrackedItemData,
            baselineTarget,
        );
        // Progress as the edited bounds leave it.
        const value = clampProgress(saved.rawValue, edited.progress);
        const completes = catchUpOnEdit(
            original.milestones,
            edited.milestones,
            value,
            fired,
            saved.completed,
        );
        const waiting = waitingOnEdit(
            original.milestones,
            edited.milestones,
            saved.value,
            value,
            fired,
            completes,
        );
        return {
            value,
            completes: completes.length > 0,
            waiting: waiting
                .map(
                    (m) =>
                        m.label ||
                        localize("downtime-dnd5e.Revert.MilestoneAt", {
                            at: m.at,
                        }),
                )
                .join(", "),
        };
    });

    let descriptionEditor = $state<ReturnType<typeof RichTextEditor> | null>(
        null,
    );
    let form = $state<HTMLFormElement | null>(null);

    /**
     * Once a new target is entered, move what sat on the old one (completion
     * milestones, the maximum) so the form shows what will be saved.
     */
    function retarget() {
        draft = syncCompletionMilestones(
            $state.snapshot(draft) as TrackedItemData,
            baselineTarget,
        );
        // Blank (open-ended) keeps the baseline, so typing a target back moves things from it.
        if (draft.progress.target !== null)
            baselineTarget = draft.progress.target;
    }

    const snapshot = () => $state.snapshot(draft) as TrackedItemData;

    // ── What it is: a goal, a count, or something repeating ──────────────────

    const SHAPE_LABELS: Record<ItemShape, { label: I18nKey; hint: I18nKey }> = {
        goal: {
            label: "downtime-dnd5e.ItemEditor.Shape.Goal",
            hint: "downtime-dnd5e.ItemEditor.Shape.GoalHint",
        },
        count: {
            label: "downtime-dnd5e.ItemEditor.Shape.Count",
            hint: "downtime-dnd5e.ItemEditor.Shape.CountHint",
        },
        repeating: {
            label: "downtime-dnd5e.ItemEditor.Shape.Repeating",
            hint: "downtime-dnd5e.ItemEditor.Shape.RepeatingHint",
        },
    };

    const shape = $derived(itemShape(draft));
    const batch = $derived(batchSize(draft));
    const locks = $derived(locksWhenDone(draft));
    /** Amounts to come back to when switching shape and back. */
    let goalAmount = untrack(
        () => original.progress.target ?? getSetting("totalToComplete"),
    );
    let batchAmount = untrack(() => batchSize(original) ?? 8);

    function setShape(next: ItemShape) {
        retarget();
        if (shape === "goal" && draft.progress.target !== null)
            goalAmount = draft.progress.target;
        if (shape === "repeating" && batch !== null) batchAmount = batch;
        draft = withShape(
            snapshot(),
            next,
            next === "goal" ? goalAmount : batchAmount,
            randomId,
            localize,
        );
        if (draft.progress.target !== null)
            baselineTarget = draft.progress.target;
    }

    function setDoneAt(value: string) {
        const target = parseFinite(value);
        // Blank or below 1 waits for a number: a goal keeps a target.
        if (target !== null && target >= 1) draft.progress.target = target;
    }

    function setBatch(value: string) {
        const size = parseFinite(value);
        if (size !== null && size >= 1) draft = withBatchSize(snapshot(), size);
    }

    function setLock(lock: boolean) {
        retarget();
        draft = withLockWhenDone(snapshot(), lock, randomId);
    }

    /** The example last applied, for the notice. */
    let applied = $state<string | null>(null);

    function useStarter(id: string) {
        const starter = STARTERS.find((s) => s.id === id);
        if (!starter) return;
        draft = applyPreset(
            snapshot(),
            { kind: "starter", id: id as StarterId },
            randomId,
            localize,
        );
        baselineTarget = draft.progress.target;
        applied = localize(starter.label);
        methodOpen = draft.methods[0] ? { [draft.methods[0].id]: true } : {};
    }

    // ── Sections ────────────────────────────────────────────────────────────

    type SectionId = "essentials" | "methods" | "milestones" | "access";

    const sectionOpen = $state({
        methods: true,
        milestones: false,
        access: false,
    });
    /** Method cards open, by id: one just added, to set up straight away. */
    let methodOpen = $state<Record<string, boolean>>({});
    /** Goes up each time saving is stopped, so method cards open on their problems. */
    let reveal = $state(0);

    /** Milestones beyond the ones "done at" / "a batch every" stand for. */
    const ownMilestones = $derived(
        draft.milestones.filter((m) => !isShapeMilestone(draft, m)),
    );
    const milestonesSummary = $derived(
        [
            ownMilestones.length
                ? localize("downtime-dnd5e.Count.Milestones", {
                      count: ownMilestones.length,
                  })
                : null,
            draft.approval === "GM"
                ? localize("downtime-dnd5e.ItemEditor.GMApproves")
                : draft.approval === "AUTO"
                  ? localize("downtime-dnd5e.ItemEditor.NoApproval")
                  : null,
        ]
            .filter((part) => part !== null)
            .join(" · "),
    );
    /** Progress kept within a floor or ceiling other than the usual 0 and target. */
    const limitsInUse = $derived(
        draft.progress.min !== 0 ||
            draft.progress.max !== draft.progress.target,
    );
    /** The minimum and maximum fields show once asked for, or when set. */
    let limitsShown = $state(untrack(() => limitsInUse));

    function clearLimits() {
        draft.progress.min = 0;
        draft.progress.max = draft.progress.target;
        limitsShown = false;
    }

    // Opened from the store's sheet (or the world list), so the store is in memory.
    const categories = untrack(() => getCategoriesSync(store));
    /** Other items in the same store, for requirements that point at them. */
    const otherItems = untrack(() =>
        getTrackedItemsSync(store)
            .filter((other) => other.id !== original.id)
            .map((other) => other.toJSON()),
    );
    /** World items, which a character's item can also require progress on. */
    const worldItems = untrack(() =>
        store.kind === "ACTOR"
            ? getTrackedItemsSync(WORLD_STORE).map((other) => other.toJSON())
            : [],
    );

    const at = (where: string, problem: string) =>
        localize("downtime-dnd5e.ItemEditor.ProblemAt", { where, problem });

    type Problem = {
        section: SectionId;
        message: string;
        /** A method's problem: which method, and whether it's in its requirements. */
        method?: { id: string; requirements: boolean };
    };

    /** Incomplete or always-failing configuration, by section. */
    function blockingProblems(data: TrackedItemData): Problem[] {
        const refs = {
            self: data,
            sameStore: [data, ...otherItems],
            worldStore: worldItems.length ? worldItems : null,
            actingActorStore: null,
        };
        const check = (
            section: SectionId,
            where: string,
            requirements: Requirement[],
            method?: Problem["method"],
        ) =>
            requirements.flatMap((requirement) =>
                requirementProblems(requirement, localize, refs)
                    .filter((p) => p.blocking)
                    .map((p) => ({
                        section,
                        message: at(where, p.message),
                        method,
                    })),
            );
        const milestoneContext = {
            store,
            progress: data.progress,
            items: otherItems,
            t: localize,
        };
        const milestoneIssues = data.milestones.flatMap((m) => {
            const where = localize("downtime-dnd5e.ItemEditor.MilestoneWhere", {
                milestone:
                    m.label ||
                    localize("downtime-dnd5e.Revert.MilestoneAt", { at: m.at }),
            });
            return [
                ...milestoneProblems(m, milestoneContext),
                ...m.actions.flatMap((a) =>
                    actionProblems(a, milestoneContext),
                ),
            ]
                .filter((p) => p.blocking)
                .map((p) => ({
                    section: "milestones" as const,
                    message: at(where, p.message),
                }));
        });
        const methodName = (m: MethodData) =>
            m.name || localize("downtime-dnd5e.ItemEditor.AMethod");
        const { min, max } = data.progress;
        return [
            ...(data.name.trim()
                ? []
                : [
                      {
                          section: "essentials" as const,
                          message: localize(
                              "downtime-dnd5e.ItemEditor.NeedsName",
                          ),
                      },
                  ]),
            ...data.methods.flatMap((m) =>
                methodProblems(m, localize).map((problem) => ({
                    section: "methods" as const,
                    message: at(methodName(m), problem),
                    method: { id: m.id, requirements: false },
                })),
            ),
            ...data.methods.flatMap((m) =>
                check("methods", methodName(m), m.requirements, {
                    id: m.id,
                    requirements: true,
                }),
            ),
            ...milestoneIssues,
            ...check(
                "access",
                localize("downtime-dnd5e.ItemEditor.ItemRequirements"),
                data.requirements,
            ),
            ...(min !== null && max !== null && min > max
                ? [
                      {
                          section: "essentials" as const,
                          message: localize(
                              "downtime-dnd5e.ItemEditor.MinAboveMax",
                              { min, max },
                          ),
                      },
                  ]
                : []),
        ];
    }

    // Checked as it will be saved (after moving what sits on the target).
    const problems = $derived(
        blockingProblems(
            syncCompletionMilestones(
                $state.snapshot(draft) as TrackedItemData,
                baselineTarget,
            ),
        ),
    );
    const problemCount = (id: SectionId) =>
        problems.filter((p) => p.section === id).length;
    const methodRequirementProblems = (id: string) =>
        problems.filter((p) => p.method?.id === id && p.method.requirements)
            .length;

    // ── Methods ─────────────────────────────────────────────────────────────

    /** The kinds offered to add, in the order they're most often wanted. */
    const ADDABLE_KINDS: { kind: MethodKind; hint: I18nKey }[] = [
        { kind: "SKILL", hint: "downtime-dnd5e.MethodKind.SKILLHint" },
        { kind: "ABILITY", hint: "downtime-dnd5e.MethodKind.ABILITYHint" },
        { kind: "TOOL", hint: "downtime-dnd5e.MethodKind.TOOLHint" },
        { kind: "FIXED", hint: "downtime-dnd5e.MethodKind.FIXEDHint" },
        { kind: "MANUAL", hint: "downtime-dnd5e.MethodKind.MANUALHint" },
        { kind: "MACRO", hint: "downtime-dnd5e.MethodKind.MACROHint" },
    ];

    function addMethod(kind: MethodKind) {
        const method = defaultMethod(kind, randomId, localize);
        draft.methods.push(method);
        methodOpen = { ...methodOpen, [method.id]: true };
        sectionOpen.methods = true;
    }

    function updateMethod(index: number, method: MethodData) {
        draft.methods[index] = method;
    }

    async function removeMethod(index: number) {
        const method = draft.methods[index];
        if (!method) return;
        const { id, name } = method;
        const count = uses[id] ?? 0;
        if (count > 0) {
            const body = localize(
                "downtime-dnd5e.MethodEditor.RemoveUsedBody",
                {
                    method: name,
                    count,
                },
            );
            const ok = await confirm(
                localize("downtime-dnd5e.MethodEditor.RemoveUsedTitle"),
                `<p>${escapeHTML(body)}</p>`,
            );
            if (!ok) return;
        }
        // Found again by id: the list may have changed while the dialog was open.
        const position = draft.methods.findIndex((m) => m.id === id);
        if (position < 0) return;
        draft.methods.splice(position, 1);
        draft.milestones = withoutMethodReferences(
            $state.snapshot(draft.milestones) as MilestoneData[],
            id,
        );
    }

    function moveMethod(index: number, direction: -1 | 1) {
        const target = index + direction;
        if (target < 0 || target >= draft.methods.length) return;
        const [method] = draft.methods.splice(index, 1);
        draft.methods.splice(target, 0, method!);
    }

    async function copyRaw(raw: unknown) {
        await copyToClipboard(JSON.stringify(raw, null, 2));
        notifyInfo(localize("downtime-dnd5e.Notify.Copied"));
    }

    function pickImage() {
        openImagePicker(draft.img, (path) => (draft.img = path));
    }

    // ── Saving ──────────────────────────────────────────────────────────────

    /** Item fields as the form names them, for "changed elsewhere". */
    const FIELD_LABELS: Partial<Record<EditableField, I18nKey | CoreI18nKey>> =
        {
            name: "DOCUMENT.FIELDS.name.label",
            img: "downtime-dnd5e.ItemEditor.Image",
            description: "DOCUMENT.FIELDS.description.label",
            categoryId: "downtime-dnd5e.ItemEditor.Category",
            hidden: "downtime-dnd5e.ItemEditor.HiddenFromPlayers",
            preset: "downtime-dnd5e.ItemEditor.WhatIsIt",
            progress: "downtime-dnd5e.ItemEditor.Progress",
            requirements: "downtime-dnd5e.ItemEditor.ItemRequirements",
            approval: "downtime-dnd5e.ItemEditor.RewardsNeedGMApproval",
            methods: "downtime-dnd5e.ItemEditor.Section.Methods",
            milestones: "downtime-dnd5e.ItemEditor.Section.Milestones",
        };

    /** Whether to save over `fields`, which changed elsewhere since the editor opened. */
    async function confirmOverwrite(fields: EditableField[]) {
        const body = localize(
            "downtime-dnd5e.ItemEditor.ChangedElsewhereBody",
            {
                fields: fields
                    .map((field) => {
                        const label = FIELD_LABELS[field];
                        return label ? localize(label) : field;
                    })
                    .join(", "),
            },
        );
        return confirm(
            localize("downtime-dnd5e.ItemEditor.ChangedElsewhereTitle"),
            `<p>${escapeHTML(body)}</p>`,
        );
    }

    /** Open every section with a problem, and scroll to the first. */
    async function revealProblems() {
        for (const { section } of problems)
            if (section !== "essentials") sectionOpen[section] = true;
        reveal += 1;
        await tick();
        const first = problems[0];
        if (problems.some((p) => p.section === "essentials") && limitsInUse)
            limitsShown = true;
        const where = first?.method
            ? `[data-method-id="${first.method.id}"]`
            : first?.section === "essentials"
              ? draft.name.trim()
                  ? ".limits"
                  : ".needs-name"
              : `[data-section="${first?.section}"]`;
        form?.querySelector(where)?.scrollIntoView({
            block: "nearest",
            behavior: "smooth",
        });
    }

    async function save(event: SubmitEvent) {
        event.preventDefault();
        // The HTML source view passes its edits on only once it loses focus.
        descriptionEditor?.flush();
        error = null;
        if (problems.length) {
            error = problems.map((p) => p.message).join(" — ");
            await revealProblems();
            return;
        }
        saving = true;
        try {
            const synced = syncCompletionMilestones(
                $state.snapshot(draft) as TrackedItemData,
                baselineTarget,
            );
            if (item) {
                // Only what changed here: what changed elsewhere since (a
                // method moved out, say) isn't put back.
                const { changes, conflicts } = editorChanges(
                    original,
                    synced,
                    (await item.reload()).toJSON(),
                );
                if (conflicts.length && !(await confirmOverwrite(conflicts)))
                    return;
                if (Object.keys(changes).length) await item.update(changes);
            } else {
                const {
                    id: _id,
                    schemaVersion: _v,
                    history: _h,
                    quarantine: _q,
                    ...changes
                } = synced;
                await v3Api.createItem(store, changes);
            }
            await sheet.close();
        } catch (e) {
            // INVALID errors list the normaliser's issues, with where they are.
            const details = (
                e as {
                    details?: {
                        path?: string;
                        message?: LocalizedText | string;
                    }[];
                }
            ).details;
            error = [
                e instanceof Error ? e.message : String(e),
                ...(Array.isArray(details)
                    ? details.map((d) =>
                          d.path && d.message
                              ? localize("downtime-dnd5e.Data.AtPath", {
                                    path: d.path,
                                    problem: d.message,
                                })
                              : localizeText(d.message ?? null),
                      )
                    : []),
            ]
                .filter(Boolean)
                .join(" — ");
        } finally {
            saving = false;
        }
    }
</script>

<form class="item-editor" bind:this={form} onsubmit={save}>
    <div class="page">
        <div class="essentials">
            <div class="identity">
                <button
                    type="button"
                    class="avatar"
                    onclick={pickImage}
                    title={localize("downtime-dnd5e.ItemEditor.ChangeImage")}
                    aria-label={localize(
                        "downtime-dnd5e.ItemEditor.ChangeImage",
                    )}
                    ><img src={draft.img || DEFAULT_ITEM_IMG} alt="" /><span
                        class="avatar-edit"><i class="fas fa-pen"></i></span
                    ></button
                >
                <div class="identity-fields">
                    <input
                        class="name"
                        class:needs-name={!draft.name.trim()}
                        type="text"
                        bind:value={draft.name}
                        placeholder={localize("DOCUMENT.FIELDS.name.label")}
                        aria-label={localize("DOCUMENT.FIELDS.name.label")}
                    />
                    <div class="identity-row">
                        <label class="category"
                            ><span class="field-label"
                                >{localize(
                                    "downtime-dnd5e.ItemEditor.Category",
                                )}</span
                            >
                            <select
                                value={draft.categoryId ?? ""}
                                onchange={(e) =>
                                    (draft.categoryId =
                                        e.currentTarget.value || null)}
                            >
                                <option value=""
                                    >{localize(
                                        "downtime-dnd5e.ItemEditor.Uncategorised",
                                    )}</option
                                >
                                {#each categories as category (category.id)}
                                    <option value={category.id}
                                        >{category.name}</option
                                    >
                                {/each}
                            </select>
                        </label>
                        <label class="toggle-pill" class:on={draft.hidden}
                            ><input
                                type="checkbox"
                                bind:checked={draft.hidden}
                            /><i
                                class="fas {draft.hidden
                                    ? 'fa-eye-slash'
                                    : 'fa-eye'}"
                            ></i>
                            {localize(
                                "downtime-dnd5e.ItemEditor.HiddenFromPlayers",
                            )}</label
                        >
                    </div>
                </div>
            </div>

            <div class="description">
                <RichTextEditor
                    bind:this={descriptionEditor}
                    label=""
                    name="description"
                    bind:value={draft.description}
                />
            </div>

            <div class="what">
                <span class="field-label" id="item-editor-shape-label"
                    >{localize("downtime-dnd5e.ItemEditor.WhatIsIt")}</span
                >
                <div
                    class="segmented"
                    role="radiogroup"
                    aria-labelledby="item-editor-shape-label"
                >
                    {#each ITEM_SHAPES as option (option)}
                        <button
                            type="button"
                            role="radio"
                            aria-checked={shape === option}
                            class:active={shape === option}
                            title={localize(SHAPE_LABELS[option].hint)}
                            onclick={() => setShape(option)}
                            >{localize(SHAPE_LABELS[option].label)}</button
                        >
                    {/each}
                </div>
                <div class="shape-fields">
                    {#if shape === "goal"}
                        <label class="inline-field"
                            >{localize("downtime-dnd5e.ItemEditor.DoneAt")}
                            <input
                                type="number"
                                min="1"
                                value={draft.progress.target}
                                oninput={(e) =>
                                    setDoneAt(e.currentTarget.value)}
                                onchange={(e) => {
                                    retarget();
                                    e.currentTarget.value = String(
                                        draft.progress.target ?? "",
                                    );
                                }}
                            /></label
                        >
                        <label class="check"
                            ><input
                                type="checkbox"
                                checked={locks}
                                onchange={(e) =>
                                    setLock(e.currentTarget.checked)}
                            />
                            {localize(
                                "downtime-dnd5e.ItemEditor.LockWhenDone",
                            )}</label
                        >
                    {:else if shape === "repeating"}
                        <label class="inline-field"
                            >{localize("downtime-dnd5e.ItemEditor.BatchEvery")}
                            <input
                                type="number"
                                min="1"
                                value={batch}
                                oninput={(e) => setBatch(e.currentTarget.value)}
                                onchange={(e) =>
                                    (e.currentTarget.value = String(
                                        batch ?? "",
                                    ))}
                            /></label
                        >
                    {/if}
                    {#if !limitsShown}
                        <button
                            type="button"
                            class="link"
                            onclick={() => (limitsShown = true)}
                            ><i class="fas fa-plus"></i>
                            {localize(
                                "downtime-dnd5e.ItemEditor.AddLimits",
                            )}</button
                        >
                    {/if}
                    <span class="shape-hint"
                        >{localize(SHAPE_LABELS[shape].hint)}</span
                    >
                </div>
                {#if limitsShown}
                    <span class="field-label"
                        >{localize("downtime-dnd5e.ItemEditor.Limits")}</span
                    >
                    <div class="shape-fields limits">
                        <label class="inline-field"
                            >{localize("downtime-dnd5e.ItemEditor.Minimum")}
                            <input
                                type="number"
                                value={draft.progress.min ?? ""}
                                placeholder="−∞"
                                oninput={(e) =>
                                    (draft.progress.min = parseFinite(
                                        e.currentTarget.value,
                                    ))}
                            /></label
                        >
                        <label class="inline-field"
                            >{localize("downtime-dnd5e.ItemEditor.Maximum")}
                            <input
                                type="number"
                                value={draft.progress.max ?? ""}
                                placeholder="∞"
                                oninput={(e) =>
                                    (draft.progress.max = parseFinite(
                                        e.currentTarget.value,
                                    ))}
                            /></label
                        >
                        <button type="button" class="link" onclick={clearLimits}
                            ><i class="fas fa-xmark"></i>
                            {localize(
                                "downtime-dnd5e.ItemEditor.RemoveLimits",
                            )}</button
                        >
                        <span class="shape-hint"
                            >{localize(
                                "downtime-dnd5e.ItemEditor.LimitsHint",
                            )}</span
                        >
                    </div>
                {/if}
            </div>

            {#if creating}
                <div class="example">
                    <select
                        value=""
                        aria-label={localize(
                            "downtime-dnd5e.ItemEditor.StartFromExample",
                        )}
                        onchange={(e) => {
                            useStarter(e.currentTarget.value);
                            e.currentTarget.value = "";
                        }}
                    >
                        <option value=""
                            >{localize(
                                "downtime-dnd5e.ItemEditor.StartFromExample",
                            )}</option
                        >
                        {#each STARTERS as starter (starter.id)}
                            <option
                                value={starter.id}
                                title={localize(starter.hint)}
                                >{localize(starter.label)}</option
                            >
                        {/each}
                    </select>
                    {#if applied}
                        <span class="applied"
                            ><i class="fas fa-wand-magic-sparkles"></i>
                            {localize(
                                "downtime-dnd5e.ItemEditor.ExampleApplied",
                                { example: applied },
                            )}</span
                        >
                    {/if}
                </div>
            {/if}
        </div>

        <EditorSection
            id="methods"
            bind:open={sectionOpen.methods}
            icon="fa-dice-d20"
            title={localize("downtime-dnd5e.ItemEditor.Section.Methods")}
            inUse={draft.methods.length > 0}
            summary={localize("downtime-dnd5e.Count.Methods", {
                count: draft.methods.length,
            })}
            problems={problemCount("methods")}
        >
            {#each draft.methods as method, index (method.id)}
                <MethodEditor
                    {method}
                    bind:open={
                        () => methodOpen[method.id] ?? false,
                        (open) => (methodOpen[method.id] = open)
                    }
                    onchange={(m) => updateMethod(index, m)}
                    onremove={() => removeMethod(index)}
                    onmove={(d) => moveMethod(index, d)}
                    first={index === 0}
                    last={index === draft.methods.length - 1}
                    items={otherItems}
                    {worldItems}
                    self={draft}
                    uses={uses[method.id] ?? 0}
                    requirementProblems={methodRequirementProblems(method.id)}
                    {reveal}
                />
            {/each}
            {#if !draft.methods.length}
                <p class="hint">
                    {localize("downtime-dnd5e.ItemEditor.NoMethodsYetAdd")}
                </p>
            {/if}
            <div class="add-methods" class:compact={draft.methods.length > 0}>
                {#if draft.methods.length}
                    <span class="field-label"
                        >{localize("downtime-dnd5e.ItemEditor.AddMethod")}</span
                    >
                {/if}
                {#each ADDABLE_KINDS as { kind, hint } (kind)}
                    <button
                        type="button"
                        class="kind-tile"
                        title={localize(hint)}
                        onclick={() => addMethod(kind)}
                        ><i class="fas {METHOD_ICONS[kind]}"></i>
                        <span class="kind-label"
                            >{localize(METHOD_KIND_LABELS[kind])}</span
                        >
                        {#if !draft.methods.length}
                            <span class="kind-hint">{localize(hint)}</span>
                        {/if}
                    </button>
                {/each}
            </div>
        </EditorSection>

        <EditorSection
            id="milestones"
            bind:open={sectionOpen.milestones}
            icon="fa-flag-checkered"
            title={localize("downtime-dnd5e.ItemEditor.Section.Milestones")}
            inUse={milestonesSummary !== ""}
            summary={milestonesSummary}
            problems={problemCount("milestones")}
        >
            <p class="hint">
                {localize("downtime-dnd5e.ItemEditor.WhatHappensAlongThe")}
            </p>
            <label class="field"
                ><span class="field-label"
                    >{localize(
                        "downtime-dnd5e.ItemEditor.RewardsNeedGMApproval",
                    )}</span
                >
                <select bind:value={draft.approval}>
                    <option value="WORLD_DEFAULT"
                        >{localize(
                            "downtime-dnd5e.ItemEditor.WorldDefault",
                        )}</option
                    >
                    <option value="AUTO">{localize("COMMON.No")}</option>
                    <option value="GM"
                        >{localize(
                            "downtime-dnd5e.ItemEditor.YesWhenAPlayer",
                        )}</option
                    >
                </select>
            </label>
            <MilestonesEditor
                milestones={draft.milestones}
                onchange={(milestones) => (draft.milestones = milestones)}
                {store}
                methods={draft.methods}
                items={otherItems}
                target={draft.progress.target}
                progress={draft.progress}
                {fired}
            />
        </EditorSection>

        <EditorSection
            id="access"
            bind:open={sectionOpen.access}
            icon="fa-user-lock"
            title={localize("downtime-dnd5e.ItemEditor.Section.Access")}
            inUse={draft.requirements.length > 0}
            summary={localize("downtime-dnd5e.Count.Requirements", {
                count: draft.requirements.length,
            })}
            problems={problemCount("access")}
        >
            <p class="hint">
                {localize("downtime-dnd5e.ItemEditor.WhoCanSeeAnd")}
            </p>
            <RequirementsEditor
                requirements={draft.requirements}
                onchange={(requirements) => (draft.requirements = requirements)}
                items={otherItems}
                {worldItems}
                self={draft}
                subject="item"
            />
        </EditorSection>

        {#if original.quarantine.length}
            <fieldset class="quarantine">
                <legend
                    ><i class="fas fa-triangle-exclamation"></i>
                    {localize(
                        "downtime-dnd5e.ItemEditor.DataThatCouldnT",
                    )}</legend
                >
                <p class="hint">
                    {localize("downtime-dnd5e.ItemEditor.ThesePartsWereSet")}
                </p>
                {#each original.quarantine as record, index (index)}
                    <div class="record">
                        <code>{record.path}</code>: {localizeText(
                            record.reason,
                        )}
                        <button
                            type="button"
                            class="inline"
                            onclick={() => copyRaw(record.raw)}
                            title={localize(
                                "downtime-dnd5e.ItemEditor.CopyTheRawData",
                            )}><i class="fas fa-copy"></i></button
                        >
                    </div>
                {/each}
            </fieldset>
        {/if}
    </div>

    {#if onSave?.completes}
        <p class="notice warning">
            <i class="fas fa-triangle-exclamation"></i>
            {localize("downtime-dnd5e.ItemEditor.TargetBelowProgress", {
                value: onSave.value,
            })}
        </p>
    {/if}
    {#if onSave?.waiting}
        <p class="notice warning">
            <i class="fas fa-triangle-exclamation"></i>
            {localize("downtime-dnd5e.ItemEditor.MilestonesWait", {
                value: onSave.value,
                milestones: onSave.waiting,
            })}
        </p>
    {/if}
    {#if error}
        <p class="error">{error}</p>
    {/if}
    <footer>
        <button type="submit" class="save" disabled={saving}
            ><i class="fas {creating ? 'fa-plus' : 'fa-save'}"></i>
            {localize(
                creating
                    ? "downtime-dnd5e.ItemEditor.Create"
                    : "downtime-dnd5e.ItemEditor.Save",
            )}</button
        >
    </footer>
</form>

<style>
    /* Tidy 5e's Quadrone look, with its own tokens: the editor isn't inside a Tidy sheet. */
    .item-editor {
        --dt-header-from: #741b2b;
        --dt-header-to: #9a2a30;
        --dt-page: #fdfbf9;
        --dt-card: #f8f4f1;
        --dt-card-dark: #f1ebe8;
        --dt-divider: #e0d8d4;
        --dt-accent: #73633f;
        --dt-on-accent: #fff;
        --dt-muted: #4b4a44;
        --dt-text: #1c1c1c;
        --dt-error: #c62828;
        --dt-chip-used-bg: #f3e7c6;
        --dt-chip-used-fg: #4a3d1f;
        --dt-radius: 0;

        display: flex;
        flex-direction: column;
        gap: 0.4rem;
        height: 100%;
        font-family:
            "Roboto Condensed",
            var(--font-body, var(--font-primary, sans-serif));
        color: var(--dt-text);
    }
    :global(.theme-dark) .item-editor {
        --dt-page: #1f2027;
        --dt-card: #252830;
        --dt-card-dark: #1a1b20;
        --dt-divider: #e0d8d440;
        --dt-accent: #c0ad81;
        --dt-on-accent: #1a1b20;
        --dt-muted: #cfd2da;
        --dt-text: #eceae6;
        --dt-error: #ef5350;
        --dt-chip-used-bg: #c0ad81;
        --dt-chip-used-fg: #1a1b20;
    }
    /* Square controls throughout, as in Tidy (Foundry's are rounded). */
    .item-editor :global(:is(input, select, textarea, button)) {
        border-radius: 0;
    }
    .page {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 0.6rem;
        padding: 0.15rem 0.2rem 0.5rem;
    }
    /* The page scrolls; its sections keep their height. */
    .page > :global(*) {
        flex-shrink: 0;
    }

    /* ── Essentials ── */
    .essentials {
        display: flex;
        flex-direction: column;
        gap: 0.65rem;
        padding: 0.75rem;
        border-radius: var(--dt-radius);
        background: var(--dt-card);
        box-shadow: 0 0 0 1px var(--dt-divider);
    }
    .identity {
        display: flex;
        gap: 0.75rem;
        align-items: center;
    }
    .avatar {
        all: unset;
        position: relative;
        flex: none;
        width: 4.5rem;
        height: 4.5rem;
        border-radius: var(--dt-radius);
        overflow: hidden;
        cursor: pointer;
        /* Dark in both themes: Foundry's default icons are white. */
        background: radial-gradient(circle at 50% 35%, #3a3d47, #1a1b20);
        box-shadow:
            0 0 0 2px var(--dt-accent),
            0 2px 6px rgba(0, 0, 0, 0.25);
    }
    .avatar img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        border: none;
    }
    .avatar-edit {
        position: absolute;
        inset: auto 0 0 0;
        display: flex;
        justify-content: center;
        padding: 0.1rem 0;
        font-size: 0.65rem;
        color: #fff;
        background: rgba(0, 0, 0, 0.55);
        opacity: 0;
        transition: opacity 0.15s ease;
    }
    .avatar:hover .avatar-edit,
    .avatar:focus-visible .avatar-edit {
        opacity: 1;
    }
    .avatar:focus-visible {
        outline: 2px solid var(--dt-accent);
        outline-offset: 2px;
    }
    .identity-fields {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 0.4rem;
    }
    input.name {
        height: auto;
        font-size: 1.5rem;
        font-weight: 700;
        font-family: inherit;
        padding: 0.1rem 0.35rem;
        background: transparent;
        border: none;
        border-bottom: 1px solid var(--dt-divider);
        border-radius: 0;
        color: var(--dt-text);
    }
    input.name:focus {
        border-bottom-color: var(--dt-accent);
        box-shadow: none;
        outline: none;
    }
    input.name.needs-name {
        border-bottom-color: var(--dt-error);
    }
    .identity-row {
        display: flex;
        gap: 0.6rem;
        align-items: center;
        flex-wrap: wrap;
    }
    .category {
        flex: 1;
        min-width: 10rem;
        display: flex;
        align-items: center;
        gap: 0.4rem;
    }
    .category select {
        flex: 1;
    }
    .field-label {
        font-size: 0.75rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--dt-muted);
        white-space: nowrap;
    }
    .toggle-pill {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        padding: 0.15rem 0.65rem;
        border-radius: 2px;
        font-size: 0.8rem;
        cursor: pointer;
        color: var(--dt-muted);
        box-shadow: inset 0 0 0 1px var(--dt-divider);
        user-select: none;
    }
    .toggle-pill input {
        position: absolute;
        opacity: 0;
        pointer-events: none;
    }
    .toggle-pill.on {
        background: var(--dt-accent);
        color: var(--dt-on-accent);
        box-shadow: none;
    }
    .toggle-pill:focus-within {
        outline: 2px solid var(--dt-accent);
        outline-offset: 1px;
    }
    .what {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 0.4rem 0.6rem;
        align-items: center;
        padding-top: 0.55rem;
        border-top: 1px solid var(--dt-divider);
    }
    .segmented {
        display: inline-flex;
        justify-self: start;
        border-radius: 2px;
        padding: 2px;
        background: var(--dt-card-dark);
        box-shadow: inset 0 0 0 1px var(--dt-divider);
    }
    .segmented button {
        all: unset;
        cursor: pointer;
        padding: 0.2rem 0.9rem;
        border-radius: 1px;
        font-size: 0.85rem;
        font-weight: 600;
        color: var(--dt-muted);
    }
    .segmented button:hover {
        color: var(--dt-text);
    }
    .segmented button.active {
        background: linear-gradient(
            to right,
            var(--dt-header-from),
            var(--dt-header-to)
        );
        color: #fff;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }
    .segmented button:focus-visible {
        outline: 2px solid var(--dt-accent);
        outline-offset: 1px;
    }
    .shape-fields {
        grid-column: 2;
        display: flex;
        align-items: center;
        gap: 0.4rem 0.9rem;
        flex-wrap: wrap;
        min-height: 1.75rem;
    }
    .inline-field {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        font-weight: 600;
        font-size: 0.85rem;
    }
    .inline-field input {
        width: 4.5rem;
    }
    .shape-hint {
        flex-basis: 100%;
        font-size: 0.78rem;
        color: var(--dt-muted);
    }
    .example {
        display: flex;
        align-items: center;
        gap: 0.6rem;
        flex-wrap: wrap;
        padding-top: 0.55rem;
        border-top: 1px dashed var(--dt-divider);
    }
    .example select {
        width: auto;
        font-size: 0.8rem;
        color: var(--dt-accent);
        font-weight: 600;
    }
    .applied {
        font-size: 0.78rem;
        color: var(--dt-muted);
    }

    .description {
        background: var(--dt-card-dark);
        box-shadow: inset 0 0 0 1px var(--dt-divider);
    }
    .description :global(.editor) {
        min-height: 5rem;
    }
    .description :global(.editor-container) {
        padding: 0.3rem 0.55rem;
    }
    .limits {
        grid-column: 2;
    }
    button.link {
        all: unset;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 0.25rem;
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--dt-accent);
    }
    button.link:hover,
    button.link:focus-visible {
        text-decoration: underline;
    }
    button.link i {
        font-size: 0.7rem;
    }

    /* ── Section contents ── */
    .add-methods {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 0.4rem;
    }
    .kind-tile {
        all: unset;
        box-sizing: border-box;
        cursor: pointer;
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 0.15rem 0.5rem;
        align-items: center;
        padding: 0.55rem 0.65rem;
        background: var(--dt-card-dark);
        box-shadow: inset 0 0 0 1px var(--dt-divider);
    }
    .kind-tile i {
        grid-row: span 2;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 1.9rem;
        height: 1.9rem;
        background: var(--dt-accent);
        color: var(--dt-on-accent);
        font-size: 0.85rem;
    }
    .kind-label {
        font-weight: 700;
        font-size: 0.9rem;
    }
    .kind-hint {
        font-size: 0.75rem;
        line-height: 1.25;
        color: var(--dt-muted);
    }
    .kind-tile:hover,
    .kind-tile:focus-visible {
        box-shadow: inset 0 0 0 1px var(--dt-accent);
        background: var(--dt-card);
    }
    /* Once there are methods: one quiet row of kinds to add. */
    .add-methods.compact {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.3rem;
    }
    .add-methods.compact .field-label {
        margin-right: 0.2rem;
    }
    .compact .kind-tile {
        display: inline-flex;
        gap: 0.35rem;
        padding: 0.2rem 0.5rem;
    }
    .compact .kind-tile i {
        width: auto;
        height: auto;
        background: none;
        color: var(--dt-accent);
        font-size: 0.75rem;
    }
    .compact .kind-label {
        font-size: 0.8rem;
        font-weight: 600;
    }
    .field {
        display: flex;
        flex-direction: column;
        gap: 0.15rem;
    }
    label.check {
        display: inline-flex;
        align-items: center;
        gap: 0.3rem;
        font-size: 0.85rem;
    }
    .hint {
        font-size: 0.8rem;
        color: var(--dt-muted);
        margin: 0;
    }
    .notice {
        margin: 0;
        font-size: 0.82rem;
        padding: 0.35rem 0.55rem;
        border-radius: 0;
        border-left: 3px solid var(--color-level-warning, #c98a00);
        background: var(--dt-card);
    }
    fieldset.quarantine {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
        border-radius: var(--dt-radius);
        border-color: var(--dt-divider);
    }
    .quarantine .record {
        font-size: 0.8rem;
        display: flex;
        gap: 0.25rem;
        align-items: center;
    }
    button.inline {
        width: auto;
        flex: none;
    }
    .error {
        color: var(--dt-error);
        font-size: 0.85rem;
        margin: 0;
    }
    footer {
        display: flex;
        justify-content: flex-end;
        border-top: 1px solid var(--dt-divider);
        padding-top: 0.4rem;
    }
    footer .save {
        width: auto;
        min-width: 8rem;
        font-weight: 700;
    }
</style>
