<script lang="ts">
    import { localize } from "../../foundry/i18n";
    /**
     * Result-band ladder, as rows of "if the roll … then …" in evaluation
     * order: the first match wins, and the last "any other roll" row is
     * fixed. Thresholds show their resulting totals for the current DC.
     */
    import { randomId } from "../../foundry/utils";
    import {
        describeCondition,
        insertBand,
        isOtherwise,
        moveBand,
        newConditionalBand,
        removeBand,
        updateBand,
    } from "../../model/authoring/editing";
    import type {
        BandCondition,
        CountsAs,
        ResultBand,
        ResultTable,
    } from "../../types/data";
    import DeltaInput from "./DeltaInput.svelte";

    type Props = {
        table: ResultTable;
        dc: number | null;
        /** The roll can bring its own DC (a tool activity's) when `dc` is blank. */
        dcFromRoll?: boolean;
        onchange: (table: ResultTable) => void;
    };

    const { table, dc, dcFromRoll = false, onchange }: Props = $props();

    /** "Total vs DC" conditions can match: there's a DC, or the roll may bring one. */
    const canUseDc = $derived(dc !== null || dcFromRoll);

    const snapshot = () => $state.snapshot(table) as ResultTable;

    function patchBand(index: number, fields: Partial<ResultBand>) {
        onchange(updateBand(snapshot(), index, fields));
    }

    function patchCondition(
        bandIndex: number,
        conditionIndex: number,
        fields: Partial<BandCondition>,
    ) {
        const band = snapshot().bands[bandIndex]!;
        const when = band.when.map((c, i) =>
            i === conditionIndex ? { ...c, ...fields } : c,
        );
        patchBand(bandIndex, { when });
    }

    function addCondition(bandIndex: number) {
        const band = snapshot().bands[bandIndex]!;
        patchBand(bandIndex, {
            when: [...band.when, { on: "NATURAL", op: "eq", value: 20 }],
        });
    }

    function removeCondition(bandIndex: number, conditionIndex: number) {
        const band = snapshot().bands[bandIndex]!;
        if (band.when.length <= 1) return; // a conditional band keeps at least one condition
        patchBand(bandIndex, {
            when: band.when.filter((_, i) => i !== conditionIndex),
        });
    }

    /** A new row, above "any other roll" (which stays last). */
    function add() {
        const current = snapshot();
        const last = current.bands.length - 1;
        const fallback = current.bands[last];
        onchange(
            insertBand(
                current,
                Math.max(last, 0),
                fallback && isOtherwise(fallback) ? "above" : "below",
                newConditionalBand(randomId, canUseDc),
            ),
        );
    }
</script>

<div class="bands">
    <p class="hint">
        {localize("downtime-dnd5e.BandsEditor.CheckedTopToBottom")}
    </p>
    {#each table.bands as band, index (band.id)}
        {@const otherwise =
            isOtherwise(band) && index === table.bands.length - 1}
        <div class="band" class:otherwise>
            <div class="when">
                <span class="step"
                    >{localize(
                        otherwise
                            ? "downtime-dnd5e.BandsEditor.Otherwise"
                            : "downtime-dnd5e.BandsEditor.If",
                    )}</span
                >
                {#if !otherwise}
                    <div class="conditions">
                        {#each band.when as condition, ci (ci)}
                            <div class="condition">
                                {#if ci > 0}<span class="and"
                                        >{localize(
                                            "downtime-dnd5e.BandsEditor.AndWord",
                                        )}</span
                                    >{/if}
                                <select
                                    value={condition.on}
                                    onchange={(e) =>
                                        patchCondition(index, ci, {
                                            on: e.currentTarget
                                                .value as BandCondition["on"],
                                        })}
                                >
                                    <option value="MARGIN" disabled={!canUseDc}
                                        >{localize(
                                            "downtime-dnd5e.BandsEditor.TotalVsDC",
                                        )}</option
                                    >
                                    <option value="TOTAL"
                                        >{localize(
                                            "downtime-dnd5e.BandsEditor.Total",
                                        )}</option
                                    >
                                    <option value="NATURAL"
                                        >{localize(
                                            "downtime-dnd5e.BandsEditor.NaturalD20",
                                        )}</option
                                    >
                                </select>
                                <select
                                    class="op"
                                    value={condition.op}
                                    onchange={(e) =>
                                        patchCondition(index, ci, {
                                            op: e.currentTarget
                                                .value as BandCondition["op"],
                                        })}
                                >
                                    <option value="gte">≥</option>
                                    <option value="gt">&gt;</option>
                                    <option value="eq">=</option>
                                    <option value="lte">≤</option>
                                    <option value="lt">&lt;</option>
                                </select>
                                <input
                                    type="number"
                                    value={condition.value}
                                    oninput={(e) => {
                                        const value =
                                            e.currentTarget.valueAsNumber;
                                        if (Number.isFinite(value))
                                            patchCondition(index, ci, {
                                                value,
                                            });
                                    }}
                                />
                                <span class="preview"
                                    >{describeCondition(
                                        condition,
                                        dc,
                                        localize,
                                    )}</span
                                >
                                {#if band.when.length > 1}
                                    <button
                                        type="button"
                                        class="icon"
                                        onclick={() =>
                                            removeCondition(index, ci)}
                                        title={localize(
                                            "downtime-dnd5e.BandsEditor.RemoveCondition",
                                        )}
                                        aria-label={localize(
                                            "downtime-dnd5e.BandsEditor.RemoveCondition",
                                        )}><i class="fas fa-xmark"></i></button
                                    >
                                {/if}
                            </div>
                        {/each}
                        <button
                            type="button"
                            class="link"
                            onclick={() => addCondition(index)}
                            >{localize(
                                "downtime-dnd5e.BandsEditor.And",
                            )}</button
                        >
                    </div>
                    <div class="controls">
                        <button
                            type="button"
                            class="icon"
                            disabled={index === 0}
                            onclick={() =>
                                onchange(moveBand(snapshot(), index, -1))}
                            title={localize(
                                "downtime-dnd5e.BandsEditor.MoveUp",
                            )}
                            aria-label={localize(
                                "downtime-dnd5e.BandsEditor.MoveUp",
                            )}><i class="fas fa-arrow-up"></i></button
                        >
                        <button
                            type="button"
                            class="icon"
                            disabled={moveBand(table, index, 1) === table}
                            onclick={() =>
                                onchange(moveBand(snapshot(), index, 1))}
                            title={localize(
                                "downtime-dnd5e.BandsEditor.MoveDown",
                            )}
                            aria-label={localize(
                                "downtime-dnd5e.BandsEditor.MoveDown",
                            )}><i class="fas fa-arrow-down"></i></button
                        >
                        <button
                            type="button"
                            class="icon remove"
                            onclick={() =>
                                onchange(removeBand(snapshot(), index))}
                            title={localize(
                                "downtime-dnd5e.BandsEditor.Remove",
                            )}
                            aria-label={localize(
                                "downtime-dnd5e.BandsEditor.Remove",
                            )}><i class="fas fa-trash"></i></button
                        >
                    </div>
                {/if}
            </div>
            <div class="then">
                <span class="step"
                    >{localize("downtime-dnd5e.BandsEditor.Then")}</span
                >
                <DeltaInput
                    delta={band.effect.delta}
                    onchange={(delta) =>
                        patchBand(index, { effect: { delta } })}
                />
                <label
                    >{localize("downtime-dnd5e.BandsEditor.CountsAs")}
                    <select
                        value={band.countsAs ?? ""}
                        onchange={(e) =>
                            patchBand(index, {
                                countsAs: (e.currentTarget.value ||
                                    null) as CountsAs,
                            })}
                    >
                        <option value="SUCCESS"
                            >{localize(
                                "downtime-dnd5e.BandsEditor.Success",
                            )}</option
                        >
                        <option value="FAILURE"
                            >{localize(
                                "downtime-dnd5e.BandsEditor.Failure",
                            )}</option
                        >
                        <option value=""
                            >{localize(
                                "downtime-dnd5e.BandsEditor.Neither",
                            )}</option
                        >
                    </select>
                </label>
                <label class="label"
                    >{localize("downtime-dnd5e.BandsEditor.Label")}
                    <input
                        type="text"
                        value={band.label}
                        placeholder={localize(
                            "downtime-dnd5e.BandsEditor.EGCritical",
                        )}
                        oninput={(e) =>
                            patchBand(index, { label: e.currentTarget.value })}
                    /></label
                >
            </div>
        </div>
    {/each}
    <button type="button" class="add" onclick={add}
        ><i class="fas fa-plus"></i>
        {localize("downtime-dnd5e.BandsEditor.AddAResult")}</button
    >
</div>

<style>
    .bands {
        display: flex;
        flex-direction: column;
        gap: 0.3rem;
    }
    .hint {
        margin: 0;
        font-size: 0.75rem;
        color: var(--dt-muted, inherit);
        opacity: 0.85;
    }
    .band {
        display: flex;
        flex-direction: column;
        gap: 0.3rem;
        padding: 0.35rem 0.5rem;
        background: var(--dt-card, transparent);
        box-shadow:
            inset 3px 0 0 var(--dt-accent, #888),
            inset 0 0 0 1px var(--dt-divider, #ccc);
    }
    .band.otherwise {
        box-shadow:
            inset 3px 0 0 var(--dt-divider, #ccc),
            inset 0 0 0 1px var(--dt-divider, #ccc);
    }
    .when,
    .then {
        display: flex;
        gap: 0.5rem;
        align-items: flex-start;
    }
    .then {
        align-items: end;
        flex-wrap: wrap;
    }
    .step {
        flex: none;
        width: 3.2rem;
        padding-top: 0.3rem;
        font-size: 0.72rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--dt-accent, inherit);
    }
    .then .step {
        align-self: center;
        padding-top: 0.8rem;
    }
    .otherwise .when .step {
        width: auto;
        padding-top: 0;
    }
    .conditions {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 0.2rem;
        align-items: flex-start;
    }
    .condition {
        display: flex;
        gap: 0.25rem;
        align-items: center;
        flex-wrap: wrap;
    }
    .condition select {
        width: auto;
    }
    .condition select.op {
        width: 3rem;
    }
    .condition input {
        width: 4rem;
    }
    .and {
        font-size: 0.72rem;
        font-style: italic;
        color: var(--dt-muted, inherit);
    }
    .preview {
        font-size: 0.75rem;
        color: var(--dt-muted, inherit);
        opacity: 0.85;
    }
    label {
        display: flex;
        flex-direction: column;
        font-size: 0.78rem;
    }
    label.label {
        flex: 1 1 8rem;
    }
    .controls {
        flex: none;
        display: flex;
        gap: 0.1rem;
    }
    button.icon {
        width: 1.6rem;
        height: 1.6rem;
        min-height: 0;
        line-height: 1;
        padding: 0;
        border: none;
        background: transparent;
        box-shadow: none;
        font-size: 0.75rem;
    }
    button.icon:hover:not(:disabled) {
        background: var(--dt-divider, #ddd);
    }
    button.icon.remove:hover {
        color: var(--dt-error, #c00);
    }
    button.icon:disabled {
        opacity: 0.3;
    }
    button.link {
        all: unset;
        cursor: pointer;
        font-size: 0.75rem;
        font-weight: 600;
        color: var(--dt-accent, inherit);
    }
    button.add {
        width: auto;
        align-self: flex-start;
    }
</style>
