<script lang="ts">
    /**
     * One progression method, as a card: folded, its kind, name and what it
     * does; open, the essentials (kind, name, description, what's rolled and
     * its DC, and its result: "+N on a success", or a results table), with
     * the rest (usage limits, requirements, image and visibility) in
     * sections of their own that say whether they're in use.
     */
    import { untrack } from "svelte";
    import { localize } from "../../foundry/i18n";
    import {
        abilityChoices,
        skillChoices,
        toolChoices,
    } from "../../dnd5e/config";
    import { escapeHTML, randomId } from "../../foundry/utils";
    import { confirm } from "../../foundry/dialogs";
    import { pickImage as openImagePicker } from "../../foundry/applications";
    import {
        changeMethodKind,
        dcFromRoll,
        defaultUsageRule,
        isDefaultResultTable,
        methodProblems,
        setAsideBands,
        swapDefaultResultTable,
        METHOD_KIND_LABELS,
    } from "../../model/authoring/editing";
    import {
        simpleSuccessAmount,
        withSimpleSuccessAmount,
    } from "../../model/authoring/shape";
    import type {
        CountsAs,
        DeltaSpec,
        MethodData,
        MethodKind,
        ResultBand,
        ResultTable,
        ToolFallback,
        TrackedItemData,
    } from "../../types/data";
    import { METHOD_ICONS, methodSummary } from "../describe";
    import BandsEditor from "./BandsEditor.svelte";
    import RequirementsEditor from "./RequirementsEditor.svelte";
    import UsageEditor from "./UsageEditor.svelte";
    import DeltaInput from "./DeltaInput.svelte";
    import EditorSection from "./EditorSection.svelte";
    import { isReadOnly, pressOnKey } from "./readOnly";
    import { isOneOf } from "../../lib/guards";
    import { parseFinite } from "../../lib/values";

    type Props = {
        method: MethodData;
        onchange: (method: MethodData) => void;
        onremove: () => void;
        onmove: (direction: -1 | 1) => void;
        first: boolean;
        last: boolean;
        /** Other items in the store, for requirements that point at them. */
        items: readonly TrackedItemData[];
        /** World items, also offered to requirements on a character's item. */
        worldItems?: readonly TrackedItemData[];
        /** The item being edited (draft). */
        self: TrackedItemData;
        /** How often the saved method has been used. */
        uses?: number;
        open?: boolean;
        /** Blocking problems in the method's requirements (checked by the item editor). */
        requirementProblems?: number;
        /** Goes up when saving was stopped: the card opens on what needs fixing. */
        reveal?: number;
    };

    let {
        method,
        onchange,
        onremove,
        onmove,
        first,
        last,
        items,
        worldItems = [],
        self,
        uses = 0,
        open = $bindable(false),
        requirementProblems = 0,
        reveal = 0,
    }: Props = $props();

    const abilities = abilityChoices();
    const skills = skillChoices();
    const tools = toolChoices();

    const parts = $state({
        usage: false,
        requirements: false,
        details: false,
    });

    function patch(fields: Record<string, unknown>) {
        onchange({ ...$state.snapshot(method), ...fields } as MethodData);
    }

    /**
     * Bands a swap of default tables (DC cleared, kind changed) left out:
     * swapping back gives them their ids again, for usage rules counting them.
     */
    let setAside: ResultBand[] = [];
    function rememberSetAside(before: MethodData, after: MethodData) {
        setAside = setAsideBands(before, after, setAside);
    }

    function setKind(kind: MethodKind) {
        const before = $state.snapshot(method) as MethodData;
        const after = changeMethodKind(
            before,
            kind,
            randomId,
            localize,
            setAside,
        );
        rememberSetAside(before, after);
        onchange(after);
    }

    function setDc(value: string) {
        const dc = value.trim() === "" ? null : Number(value);
        if (dc !== null && !Number.isFinite(dc)) return;
        const before = $state.snapshot(method) as MethodData & {
            dc: number | null;
            results: ResultTable;
        };
        // Switching between "has a DC" and "no DC" swaps the default table,
        // unless it was customised. Band ids carry over.
        const results =
            isDefaultResultTable(before.results) &&
            (before.dc === null) !== (dc === null)
                ? swapDefaultResultTable(
                      before.results,
                      dc !== null,
                      randomId,
                      dcFromRoll(method.kind),
                      setAside,
                  )
                : before.results;
        const after = { ...before, dc, results } as MethodData;
        rememberSetAside(before, after);
        onchange(after);
    }

    function setSuccessAmount(value: string) {
        const amount = parseFinite(value);
        if (amount === null || !("results" in method) || !method.results)
            return;
        patch({
            results: withSimpleSuccessAmount(
                $state.snapshot(method.results) as ResultTable,
                amount,
            ),
        });
    }

    /** Back to the plain result: a custom table is thrown away, once confirmed. */
    async function useSimpleResult() {
        if (!customTable) {
            wantsTable = false;
            return;
        }
        const ok = await confirm(
            localize("downtime-dnd5e.MethodEditor.ResetTableTitle"),
            `<p>${escapeHTML(localize("downtime-dnd5e.MethodEditor.ResetTableBody"))}</p>`,
        );
        if (!ok || !check) return;
        const before = $state.snapshot(method) as MethodData & {
            dc: number | null;
            results: ResultTable;
        };
        const after = {
            ...before,
            results: swapDefaultResultTable(
                before.results,
                before.dc !== null,
                randomId,
                dcFromRoll(before.kind),
                setAside,
            ),
        } as MethodData;
        rememberSetAside(before, after);
        onchange(after);
        wantsTable = false;
    }

    function setFallback(kind: string, key: string) {
        let fallback: ToolFallback | null = null;
        if (kind === "SKILL")
            fallback = { kind, skill: (key || "ath") as never };
        if (kind === "ABILITY")
            fallback = { kind, ability: (key || "str") as never };
        patch({ fallback });
    }

    function pickImage() {
        openImagePicker(method.img ?? "", (path) => patch({ img: path }));
    }

    const check = $derived(
        isOneOf(method, "kind", ["ABILITY", "SKILL", "TOOL"]) ? method : null,
    );
    /** A check's "+N on a success", while its table is the plain one. */
    const successAmount = $derived(
        check ? simpleSuccessAmount(check.results) : null,
    );
    const customTable = $derived(
        check !== null &&
            successAmount === null &&
            !isDefaultResultTable(check.results),
    );

    /** Asked for a results table while the method still has the plain one. */
    let wantsTable = $state(false);
    const showTable = $derived(customTable || wantsTable);
    const problems = $derived(
        methodProblems($state.snapshot(method) as MethodData, localize),
    );
    const problemCount = $derived(problems.length + requirementProblems);

    const usageSummary = $derived.by(() => {
        const step = method.usage?.tiers.find((tier) => tier.kind !== "NORMAL");
        if (!step) return localize("downtime-dnd5e.ItemEditor.InUse");
        return localize(
            step.kind === "DISABLE" || step.kind === "HIDE"
                ? "downtime-dnd5e.MethodEditor.UsageStops"
                : "downtime-dnd5e.MethodEditor.UsageChanges",
            { count: step.from },
        );
    });

    const appearance = $derived(
        [
            method.img ? localize("downtime-dnd5e.MethodEditor.Image") : null,
            method.hidden
                ? localize("downtime-dnd5e.MethodEditor.Hidden")
                : null,
        ].filter((part) => part !== null),
    );

    const readOnly = isReadOnly();

    // Saving was stopped: open the card, and whatever in it is set up, on its problems.
    $effect(() => {
        if (!reveal) return;
        untrack(() => {
            if (!problemCount) return;
            open = true;
            if (requirementProblems) parts.requirements = true;
            if (problems.length) parts.usage ||= method.usage !== null;
        });
    });
</script>

<div class="method-card" class:open data-method-id={method.id}>
    <header>
        <svelte:element
            this={readOnly ? "div" : "button"}
            type={readOnly ? undefined : "button"}
            role="button"
            tabindex="0"
            class="toggle"
            aria-expanded={open}
            onclick={() => (open = !open)}
            onkeydown={readOnly ? pressOnKey(() => (open = !open)) : undefined}
        >
            <i class="fas fa-chevron-right chevron"></i>
            <span
                class="kind-icon"
                title={localize(METHOD_KIND_LABELS[method.kind])}
                ><i class="fas {METHOD_ICONS[method.kind]}"></i></span
            >
            <span class="text">
                <span class="name"
                    >{method.name ||
                        localize("downtime-dnd5e.ItemEditor.AMethod")}
                    {#if method.hidden}<i
                            class="fas fa-eye-slash hidden-mark"
                            title={localize(
                                "downtime-dnd5e.MethodEditor.HiddenFromPlayers",
                            )}
                        ></i>{/if}</span
                >
                <span class="summary">{methodSummary(method)}</span>
            </span>
            {#if problemCount}
                <span
                    class="problem-badge"
                    title={localize(
                        "downtime-dnd5e.ItemEditor.NeedsAttentionBeforeSaving",
                    )}
                    ><i class="fas fa-triangle-exclamation"></i>
                    {problemCount}</span
                >
            {/if}
        </svelte:element>
        <div class="controls">
            <button
                type="button"
                disabled={first}
                onclick={() => onmove(-1)}
                title={localize("downtime-dnd5e.MethodEditor.MoveUp")}
                aria-label={localize("downtime-dnd5e.MethodEditor.MoveUp")}
                ><i class="fas fa-arrow-up"></i></button
            >
            <button
                type="button"
                disabled={last}
                onclick={() => onmove(1)}
                title={localize("downtime-dnd5e.MethodEditor.MoveDown")}
                aria-label={localize("downtime-dnd5e.MethodEditor.MoveDown")}
                ><i class="fas fa-arrow-down"></i></button
            >
            <button
                type="button"
                class="remove"
                onclick={onremove}
                title={localize("downtime-dnd5e.MethodEditor.RemoveMethod")}
                aria-label={localize(
                    "downtime-dnd5e.MethodEditor.RemoveMethod",
                )}><i class="fas fa-trash"></i></button
            >
        </div>
    </header>

    {#if open}
        <div class="body">
            {#if uses > 0}
                <p class="hint">
                    {localize("downtime-dnd5e.MethodEditor.Used", {
                        count: uses,
                    })}
                </p>
            {/if}
            <div class="grid">
                <label
                    >{localize("downtime-dnd5e.MethodEditor.Kind")}
                    <select
                        value={method.kind}
                        onchange={(e) =>
                            setKind(e.currentTarget.value as MethodKind)}
                    >
                        {#each Object.entries(METHOD_KIND_LABELS) as [kind, label] (kind)}
                            <option value={kind}>{localize(label)}</option>
                        {/each}
                    </select>
                </label>
                <label class="wide"
                    >{localize("DOCUMENT.FIELDS.name.label")}
                    <input
                        type="text"
                        value={method.name}
                        oninput={(e) => patch({ name: e.currentTarget.value })}
                    /></label
                >

                {#if method.kind === "ABILITY"}
                    <label
                        >{localize("downtime-dnd5e.MethodEditor.Ability")}
                        <select
                            value={method.ability}
                            onchange={(e) =>
                                patch({ ability: e.currentTarget.value })}
                        >
                            {#each abilities as a (a.key)}<option value={a.key}
                                    >{a.label}</option
                                >{/each}
                        </select>
                    </label>
                {:else if method.kind === "SKILL"}
                    <label
                        >{localize("downtime-dnd5e.MethodEditor.Skill")}
                        <select
                            value={method.skill}
                            onchange={(e) =>
                                patch({ skill: e.currentTarget.value })}
                        >
                            {#each skills as s (s.key)}<option value={s.key}
                                    >{s.label}</option
                                >{/each}
                        </select>
                    </label>
                {:else if method.kind === "TOOL"}
                    <label
                        >{localize("downtime-dnd5e.MethodEditor.Tool")}
                        <select
                            value={method.tool}
                            onchange={(e) =>
                                patch({ tool: e.currentTarget.value })}
                        >
                            <option value="" disabled
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.ChooseATool",
                                )}</option
                            >
                            {#each tools as t (t.key)}<option value={t.key}
                                    >{t.label}</option
                                >{/each}
                        </select>
                    </label>
                {/if}

                {#if check}
                    <label class="narrow"
                        >{localize("downtime-dnd5e.MethodEditor.DC")}
                        <input
                            type="number"
                            value={check.dc ?? ""}
                            placeholder={localize(
                                "downtime-dnd5e.MethodEditor.DCFromRoll",
                            )}
                            title={localize(
                                "downtime-dnd5e.MethodEditor.BlankUseTheRolled",
                            )}
                            oninput={(e) => setDc(e.currentTarget.value)}
                        />
                    </label>
                {/if}

                {#if method.kind === "TOOL"}
                    <label
                        >{localize(
                            "downtime-dnd5e.MethodEditor.WithoutTheTool",
                        )}
                        <select
                            value={method.fallback?.kind ?? ""}
                            onchange={(e) =>
                                setFallback(e.currentTarget.value, "")}
                        >
                            <option value=""
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.CanTBeUsed",
                                )}</option
                            >
                            <option value="SKILL"
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.RollASkill",
                                )}</option
                            >
                            <option value="ABILITY"
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.RollAnAbility",
                                )}</option
                            >
                        </select>
                    </label>
                    {#if method.fallback?.kind === "SKILL"}
                        <label
                            >{localize(
                                "downtime-dnd5e.MethodEditor.FallbackSkill",
                            )}
                            <select
                                value={method.fallback.skill}
                                onchange={(e) =>
                                    setFallback("SKILL", e.currentTarget.value)}
                            >
                                {#each skills as s (s.key)}<option value={s.key}
                                        >{s.label}</option
                                    >{/each}
                            </select>
                        </label>
                    {:else if method.fallback?.kind === "ABILITY"}
                        <label
                            >{localize(
                                "downtime-dnd5e.MethodEditor.FallbackAbility",
                            )}
                            <select
                                value={method.fallback.ability}
                                onchange={(e) =>
                                    setFallback(
                                        "ABILITY",
                                        e.currentTarget.value,
                                    )}
                            >
                                {#each abilities as a (a.key)}<option
                                        value={a.key}>{a.label}</option
                                    >{/each}
                            </select>
                        </label>
                    {/if}
                {:else if method.kind === "FIXED"}
                    <div class="wide">
                        <DeltaInput
                            delta={method.effect.delta}
                            onchange={(delta: DeltaSpec) =>
                                patch({ effect: { delta } })}
                        />
                    </div>
                    <label
                        >{localize("downtime-dnd5e.MethodEditor.CountsAs")}
                        <select
                            value={method.countsAs ?? ""}
                            onchange={(e) =>
                                patch({
                                    countsAs: (e.currentTarget.value ||
                                        null) as CountsAs,
                                })}
                        >
                            <option value="SUCCESS"
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.Success",
                                )}</option
                            >
                            <option value="FAILURE"
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.Failure",
                                )}</option
                            >
                            <option value=""
                                >{localize(
                                    "downtime-dnd5e.MethodEditor.Neither",
                                )}</option
                            >
                        </select>
                    </label>
                {:else if method.kind === "MANUAL"}
                    <label class="check wide"
                        ><input
                            type="checkbox"
                            checked={method.gmOnly}
                            onchange={(e) =>
                                patch({ gmOnly: e.currentTarget.checked })}
                        />
                        {localize("downtime-dnd5e.MethodEditor.GMOnly")}</label
                    >
                {:else if method.kind === "MACRO"}
                    <label class="wide"
                        >{localize("downtime-dnd5e.MethodEditor.MacroUUID")}
                        <input
                            type="text"
                            value={method.macroUuid}
                            oninput={(e) =>
                                patch({ macroUuid: e.currentTarget.value })}
                        /></label
                    >
                    <label
                        >{localize("downtime-dnd5e.MethodEditor.OrName")}
                        <input
                            type="text"
                            value={method.macroName ?? ""}
                            oninput={(e) =>
                                patch({
                                    macroName: e.currentTarget.value || null,
                                })}
                        /></label
                    >
                {/if}
            </div>

            <label class="description"
                >{localize("DOCUMENT.FIELDS.description.label")}
                <textarea
                    rows="2"
                    value={method.description}
                    placeholder={localize(
                        "downtime-dnd5e.MethodEditor.DescriptionPlaceholder",
                    )}
                    oninput={(e) =>
                        patch({ description: e.currentTarget.value })}
                ></textarea>
            </label>

            {#if method.kind === "MACRO"}
                <p class="hint">
                    <!-- The key's text has <code> markup; it holds no user data. -->
                    {@html localize("downtime-dnd5e.MethodEditor.MacroHint")}
                </p>
            {/if}
            {#if check}
                <div class="outcome">
                    <span class="outcome-label" id="result-{method.id}"
                        >{localize("downtime-dnd5e.MethodEditor.Result")}</span
                    >
                    <div
                        class="segmented"
                        role="radiogroup"
                        aria-labelledby="result-{method.id}"
                    >
                        <button
                            type="button"
                            role="radio"
                            aria-checked={!showTable}
                            class:active={!showTable}
                            onclick={useSimpleResult}
                            >{localize(
                                "downtime-dnd5e.MethodEditor.Simple",
                            )}</button
                        >
                        <button
                            type="button"
                            role="radio"
                            aria-checked={showTable}
                            class:active={showTable}
                            onclick={() => (wantsTable = true)}
                            >{localize(
                                "downtime-dnd5e.MethodEditor.ResultsTable",
                            )}</button
                        >
                    </div>
                    {#if !showTable}
                        {#if successAmount !== null}
                            <label class="plus"
                                ><span>+</span><input
                                    type="number"
                                    step="any"
                                    value={successAmount}
                                    oninput={(e) =>
                                        setSuccessAmount(e.currentTarget.value)}
                                />
                                <span
                                    >{localize(
                                        "downtime-dnd5e.MethodEditor.OnSuccess",
                                    )}</span
                                ></label
                            >
                        {:else}
                            <span class="hint"
                                >{localize(
                                    check.kind === "TOOL"
                                        ? "downtime-dnd5e.MethodEditor.NoDCToolTable"
                                        : "downtime-dnd5e.MethodEditor.NoDCTable",
                                )}</span
                            >
                        {/if}
                    {/if}
                </div>
                {#if showTable}
                    <BandsEditor
                        table={check.results}
                        dc={check.dc}
                        dcFromRoll={dcFromRoll(check.kind)}
                        onchange={(results: ResultTable) => patch({ results })}
                    />
                {/if}
            {/if}

            {#each problems as problem, index (index)}
                <p class="problem">
                    <i class="fas fa-triangle-exclamation"></i>
                    {problem}
                </p>
            {/each}

            <div class="parts">
                <EditorSection
                    sub
                    bind:open={parts.usage}
                    title={localize("downtime-dnd5e.MethodEditor.UsageLimits")}
                    inUse={method.usage !== null}
                    summary={usageSummary}
                    onadd={() => {
                        if (!method.usage) patch({ usage: defaultUsageRule() });
                    }}
                    onremove={() => patch({ usage: null })}
                >
                    <UsageEditor
                        {method}
                        onchange={(usage) => patch({ usage })}
                    />
                </EditorSection>
                <EditorSection
                    sub
                    bind:open={parts.requirements}
                    title={localize("downtime-dnd5e.MethodEditor.Requirements")}
                    inUse={method.requirements.length > 0}
                    summary={localize("downtime-dnd5e.Count.Requirements", {
                        count: method.requirements.length,
                    })}
                    problems={requirementProblems}
                >
                    <RequirementsEditor
                        requirements={method.requirements}
                        onchange={(requirements) => patch({ requirements })}
                        {items}
                        {worldItems}
                        {self}
                        subject="method"
                    />
                </EditorSection>
                <EditorSection
                    sub
                    bind:open={parts.details}
                    title={localize("downtime-dnd5e.MethodEditor.Appearance")}
                    inUse={appearance.length > 0}
                    summary={appearance.join(" · ")}
                >
                    <div class="image-row">
                        <label
                            >{localize("downtime-dnd5e.MethodEditor.Image")}
                            <input
                                type="text"
                                value={method.img ?? ""}
                                placeholder={localize(
                                    "downtime-dnd5e.MethodEditor.IconOnTheMethod",
                                )}
                                oninput={(e) =>
                                    patch({
                                        img: e.currentTarget.value || null,
                                    })}
                            />
                        </label>
                        <button
                            type="button"
                            onclick={pickImage}
                            title={localize("downtime-dnd5e.ItemEditor.Browse")}
                            aria-label={localize(
                                "downtime-dnd5e.ItemEditor.Browse",
                            )}><i class="fas fa-file-image"></i></button
                        >
                    </div>
                    <label class="check"
                        ><input
                            type="checkbox"
                            checked={method.hidden}
                            onchange={(e) =>
                                patch({ hidden: e.currentTarget.checked })}
                        />
                        {localize(
                            "downtime-dnd5e.MethodEditor.HiddenFromPlayers",
                        )}</label
                    >
                </EditorSection>
            </div>
        </div>
    {/if}
</div>

<style>
    .method-card {
        background: var(--dt-card-dark, #f1ebe8);
        box-shadow: 0 0 0 1px var(--dt-divider, #e0d8d4);
    }
    .method-card.open {
        box-shadow:
            0 0 0 1px var(--dt-divider, #e0d8d4),
            inset 3px 0 0 var(--dt-accent, #73633f);
    }
    header {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        padding-right: 0.3rem;
    }
    .toggle {
        all: unset;
        box-sizing: border-box;
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.35rem 0.5rem;
        cursor: pointer;
    }
    .toggle:focus-visible {
        outline: 2px solid var(--dt-accent, #73633f);
        outline-offset: -2px;
    }
    .chevron {
        font-size: 0.65rem;
        width: 0.65rem;
        color: var(--dt-muted, #4b4a44);
        transition: transform 0.15s ease;
    }
    .open .chevron {
        transform: rotate(90deg);
    }
    .kind-icon {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 1.75rem;
        height: 1.75rem;
        background: var(--dt-accent, #73633f);
        color: var(--dt-on-accent, #fff);
        font-size: 0.8rem;
    }
    .text {
        display: flex;
        flex-direction: column;
        min-width: 0;
        line-height: 1.25;
    }
    .name {
        font-weight: 700;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .hidden-mark {
        font-size: 0.7rem;
        opacity: 0.6;
        margin-left: 0.2rem;
    }
    .summary {
        font-size: 0.78rem;
        color: var(--dt-muted, #4b4a44);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .problem-badge {
        margin-left: auto;
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 0.2rem;
        background: var(--dt-error, #d0312d);
        color: #fff;
        border-radius: 2px;
        padding: 0 0.45rem;
        font-size: 0.7rem;
        line-height: 1.35rem;
    }
    .controls {
        display: flex;
        gap: 0.1rem;
        flex: none;
    }
    .controls button {
        width: 1.6rem;
        height: 1.6rem;
        min-height: 0;
        padding: 0;
        flex: none;
        border: none;
        background: transparent;
        color: var(--dt-muted, #4b4a44);
        font-size: 0.75rem;
        box-shadow: none;
    }
    .controls button:hover:not(:disabled) {
        background: var(--dt-divider, #e0d8d4);
        color: var(--dt-text, #1c1c1c);
    }
    .controls .remove:hover:not(:disabled) {
        color: var(--dt-error, #d0312d);
    }
    .controls button:disabled {
        opacity: 0.3;
    }
    .body {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        padding: 0.25rem 0.6rem 0.6rem;
        border-top: 1px solid var(--dt-divider, #e0d8d4);
    }
    .grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
        gap: 0.4rem 0.6rem;
        align-items: end;
        padding-top: 0.35rem;
    }
    .grid .wide {
        grid-column: span 2;
    }
    .grid .narrow {
        max-width: 8rem;
    }
    label {
        display: flex;
        flex-direction: column;
        gap: 0.1rem;
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--dt-muted, #4b4a44);
    }
    label > :global(input),
    label > :global(select) {
        font-weight: normal;
        color: var(--dt-text, #1c1c1c);
    }
    label.check {
        flex-direction: row;
        align-items: center;
        gap: 0.3rem;
        font-weight: normal;
        color: var(--dt-text, #1c1c1c);
    }
    label.description textarea {
        font-weight: normal;
        font-family: inherit;
        color: var(--dt-text, #1c1c1c);
        resize: vertical;
        min-height: 2.6rem;
    }
    .outcome {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.4rem 0.7rem;
    }
    .outcome-label {
        font-size: 0.78rem;
        font-weight: 600;
        color: var(--dt-muted, #4b4a44);
    }
    .segmented {
        display: inline-flex;
        padding: 2px;
        border-radius: 2px;
        background: var(--dt-card, #f8f4f1);
        box-shadow: inset 0 0 0 1px var(--dt-divider, #e0d8d4);
    }
    .segmented button {
        all: unset;
        cursor: pointer;
        padding: 0.15rem 0.75rem;
        border-radius: 1px;
        font-size: 0.8rem;
        font-weight: 600;
        color: var(--dt-muted, #4b4a44);
    }
    .segmented button:hover {
        color: var(--dt-text, #1c1c1c);
    }
    .segmented button.active {
        background: var(--dt-accent, #73633f);
        color: var(--dt-on-accent, #fff);
    }
    .segmented button:focus-visible {
        outline: 2px solid var(--dt-accent, #73633f);
        outline-offset: 1px;
    }
    label.plus {
        flex-direction: row;
        align-items: center;
        gap: 0.3rem;
        font-weight: 700;
        font-size: 0.85rem;
        color: var(--dt-text, #1c1c1c);
    }
    label.plus input {
        width: 4rem;
    }
    label.plus span:last-child {
        font-weight: normal;
    }
    .image-row {
        display: flex;
        gap: 0.35rem;
        align-items: end;
    }
    .image-row label {
        flex: 1;
    }
    .image-row button {
        width: auto;
        flex: none;
    }
    .parts {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
    }
    .hint {
        font-size: 0.78rem;
        color: var(--dt-muted, #4b4a44);
        margin: 0;
    }
    .problem {
        font-size: 0.8rem;
        margin: 0;
        color: var(--dt-error, #d0312d);
    }
</style>
