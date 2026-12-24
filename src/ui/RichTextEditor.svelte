<script lang="ts">
    /**
     * A rich text field: Foundry's ProseMirror editor, kept in sync with
     * `value` on every edit (the HTML source view's once it loses focus; call
     * `flush` before saving). A `value` changed from outside (e.g. a preset)
     * replaces the editor, since an active editor can't be reloaded in place.
     */
    import {
        createRichTextEditor,
        type RichTextEditorHandle,
    } from "../foundry/richText";

    type Props = { label: string; name: string; value: string };

    let { label, name, value = $bindable() }: Props = $props();

    let host = $state<HTMLElement | null>(null);
    let editor: RichTextEditorHandle | null = null;
    /** What the editor holds: the value it was made with, or its last edit. */
    let current: string | null = null;

    $effect(() => {
        const next = value;
        if (!host || (editor && next === current)) return;
        current = next;
        // A destroyed editor stops calling back (its last save included).
        editor?.destroy();
        editor = createRichTextEditor(name, next, (html) => {
            current = html;
            value = html;
        });
        host.replaceChildren(editor.element);
    });

    /** Put the latest edits (the HTML source view's included) in `value` now. */
    export function flush(): void {
        editor?.flush();
    }

    // Also covers an editor still starting (its view is destroyed once built).
    $effect(() => () => {
        try {
            // Edits not passed on yet (in the HTML source view) aren't lost.
            editor?.flush();
        } finally {
            editor?.destroy();
            editor = null;
        }
    });
</script>

<div class="rich-text-field">
    <span class="label">{label}</span>
    <div class="editor-host" bind:this={host}></div>
</div>

<style>
    .rich-text-field {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
    }
    .editor-host :global(prose-mirror) {
        --min-height: 12rem;
    }
</style>
