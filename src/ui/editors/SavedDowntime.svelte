<script lang="ts">
    /**
     * A downtime kept in a journal entry, opened from it: the item editor,
     * read-only for an entry in a compendium.
     */
    import { untrack } from "svelte";
    import type { SavedEntry } from "../../foundry/compendiums";
    import { localize } from "../../foundry/i18n";
    import type { SavedDowntime } from "../../model/storage/compendium";
    import { readSaved } from "../../runtime/documents";
    import { savedDowntime } from "./savedSource";

    type Props = {
        entry: SavedEntry;
        sheet: { close(): Promise<unknown> };
    };

    const { entry, sheet }: Props = $props();

    const saved = untrack(() => readSaved(entry));

    /** The editor (loaded once it's needed), and what it shows. */
    async function load(downtime: SavedDowntime) {
        const [{ default: ItemEditor }, source] = await Promise.all([
            import("./ItemEditor.svelte"),
            savedDowntime(entry, downtime),
        ]);
        return { ItemEditor, source };
    }
</script>

{#if saved}
    {#await load(saved) then { ItemEditor, source }}
        <ItemEditor
            item={null}
            saved={source}
            store={{ kind: "ACTOR", actorUuid: "" }}
            {sheet}
        />
    {/await}
{:else}
    <p class="unreadable">
        <i class="fas fa-triangle-exclamation"></i>
        {localize("downtime-dnd5e.Compendium.Unreadable")}
    </p>
{/if}

<style>
    .unreadable {
        margin: 1rem;
    }
</style>
