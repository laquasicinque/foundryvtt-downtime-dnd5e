<script lang="ts">
    /**
     * A folding section of the item editor, in the style of Tidy 5e's sheets:
     * a header bar with the title and a chip saying whether the section is in
     * use (and how), and a red badge for what stops the item from saving.
     * "sub" sections sit inside a method card, with a lighter header.
     */
    import type { Snippet } from "svelte";
    import { localize } from "../../foundry/i18n";
    import { isReadOnly, pressOnKey } from "./readOnly";

    type Props = {
        title: string;
        icon?: string;
        open?: boolean;
        /** Whether anything in the section is set; the chip says what. */
        inUse: boolean;
        summary?: string;
        /** Problems stopping the item from saving. */
        problems?: number;
        /** "+ Add" opens the section and calls this (e.g. to switch it on). */
        onadd?: () => void;
        /** In use, a "Remove" button in the header calls this (to switch it off). */
        onremove?: () => void;
        sub?: boolean;
        /** Names the section in the page (`data-section`), to scroll to it. */
        id?: string;
        children: Snippet;
    };

    let {
        title,
        icon,
        open = $bindable(false),
        inUse,
        summary = "",
        problems = 0,
        onadd,
        onremove,
        sub = false,
        id,
        children,
    }: Props = $props();

    const readOnly = isReadOnly();

    function add() {
        open = true;
        onadd?.();
    }
</script>

<section
    class="editor-section"
    class:sub
    class:open
    class:in-use={inUse}
    data-section={id}
>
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
            {#if icon}<i class="fas {icon} icon"></i>{/if}
            <span class="title">{title}</span>
            {#if problems}
                <span
                    class="problem-badge"
                    title={localize(
                        "downtime-dnd5e.ItemEditor.NeedsAttentionBeforeSaving",
                    )}
                    ><i class="fas fa-triangle-exclamation"></i>
                    {problems}</span
                >
            {/if}
            <span class="chip" class:used={inUse}
                >{inUse
                    ? summary
                    : localize("downtime-dnd5e.ItemEditor.NotUsed")}</span
            >
        </svelte:element>
        {#if !inUse && (onadd || !open)}
            <button type="button" class="add" onclick={add}
                ><i class="fas fa-plus"></i>
                {localize("downtime-dnd5e.ItemEditor.Add")}</button
            >
        {:else if inUse && onremove}
            <button
                type="button"
                class="add remove"
                onclick={onremove}
                title={localize("downtime-dnd5e.ItemEditor.Remove")}
                aria-label={localize("downtime-dnd5e.ItemEditor.Remove")}
                ><i class="fas fa-trash"></i></button
            >
        {/if}
    </header>
    <!-- Hidden, not removed, while folded: a rich text editor keeps its unsaved edits. -->
    <div class="body" hidden={!open}>
        {@render children()}
    </div>
</section>

<style>
    .editor-section {
        border-radius: var(--dt-radius, 0);
        background: var(--dt-card, #f8f4f1);
        box-shadow: 0 0 0 1px var(--dt-divider, #e0d8d4);
        overflow: hidden;
    }
    header {
        display: flex;
        align-items: stretch;
        background: linear-gradient(
            to right,
            var(--dt-header-from, #741b2b),
            var(--dt-header-to, #9a2a30)
        );
        color: #fff;
    }
    .toggle {
        all: unset;
        box-sizing: border-box;
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 0.4rem;
        padding: 0.3rem 0.6rem;
        cursor: pointer;
    }
    .toggle:focus-visible {
        outline: 2px solid var(--dt-accent, #73633f);
        outline-offset: -2px;
    }
    .chevron {
        font-size: 0.7rem;
        width: 0.7rem;
        transition: transform 0.15s ease;
    }
    .open > header .chevron {
        transform: rotate(90deg);
    }
    .icon {
        font-size: 0.8rem;
        opacity: 0.85;
    }
    .title {
        font-weight: 700;
        font-variant: small-caps;
        letter-spacing: 0.03em;
        font-size: 0.95rem;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .chip {
        margin-left: auto;
        flex: none;
        max-width: 55%;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        border-radius: 2px;
        padding: 0.05rem 0.55rem;
        font-size: 0.72rem;
        line-height: 1.35;
        background: rgba(0, 0, 0, 0.18);
        color: rgba(255, 255, 255, 0.7);
        font-style: italic;
    }
    .chip.used {
        background: var(--dt-chip-used-bg, #f3e7c6);
        color: var(--dt-chip-used-fg, #4a3d1f);
        font-style: normal;
        font-weight: 600;
    }
    .problem-badge {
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
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.6);
    }
    .add {
        all: unset;
        flex: none;
        cursor: pointer;
        display: flex;
        align-items: center;
        gap: 0.25rem;
        padding: 0 0.65rem;
        font-size: 0.75rem;
        font-weight: 600;
        border-left: 1px solid rgba(255, 255, 255, 0.25);
    }
    .add:hover,
    .add:focus-visible {
        background: rgba(255, 255, 255, 0.15);
    }
    .body {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        padding: 0.6rem 0.7rem 0.7rem;
    }
    .body[hidden] {
        display: none;
    }

    /* Inside a method card: a quieter bar on the darker card colour. */
    .sub {
        background: var(--dt-card, #f8f4f1);
        box-shadow: 0 0 0 1px var(--dt-divider, #e0d8d4);
        border-radius: 0;
    }
    .sub > header {
        background: var(--dt-card-dark, #f1ebe8);
        color: var(--dt-text, #1c1c1c);
    }
    .sub .title {
        font-size: 0.85rem;
        color: var(--dt-accent, #73633f);
    }
    .sub .toggle {
        padding: 0.2rem 0.5rem;
    }
    .sub .chip {
        background: transparent;
        color: var(--dt-muted, #4b4a44);
        opacity: 0.75;
        padding: 0 0.3rem;
    }
    .sub .chip.used {
        background: var(--dt-accent, #73633f);
        color: var(--dt-on-accent, #fff);
        opacity: 1;
        padding: 0.05rem 0.55rem;
    }
    .sub .add {
        color: var(--dt-accent, #73633f);
        border-left-color: var(--dt-divider, #e0d8d4);
    }
    .sub .add:hover,
    .sub .add:focus-visible {
        background: var(--dt-divider, #e0d8d4);
    }
    .sub > .body {
        padding: 0.5rem 0.6rem 0.6rem;
    }
</style>
