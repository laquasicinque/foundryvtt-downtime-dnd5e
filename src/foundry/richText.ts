/**
 * Rich text written by users (tracked item descriptions). It can come from
 * actor flags, which a player who owns the actor can write directly and the
 * server doesn't clean, so it's always cleaned before it reaches the DOM.
 */
import { isGM } from "./users";

/** Foundry's HTML allowlist: no scripts, event handlers or `javascript:` URLs. */
export function cleanHTML(raw: string): string {
    return raw ? foundry.utils.cleanHTML(raw) : "";
}

/**
 * `raw` cleaned, without the unrevealed secret blocks for players (as
 * `enrichRichText` does): what to show until, or if not, enriched.
 */
export function cleanRichText(raw: string): string {
    const clean = cleanHTML(raw);
    if (!clean || isGM()) return clean;
    // A template's content is inert: nothing loads or runs while it's parsed.
    const template = document.createElement("template");
    template.innerHTML = clean;
    for (const secret of template.content.querySelectorAll(
        "section.secret:not(.revealed)",
    ))
        secret.remove();
    return template.innerHTML;
}

/**
 * `raw` cleaned, then enriched (content links, inline rolls, embeds) for
 * display. Unrevealed secret blocks are kept for GMs only. Cleaned first:
 * enrichment parses its input in the live document, where an `onerror`
 * would run.
 */
export async function enrichRichText(raw: string): Promise<string> {
    const clean = cleanHTML(raw);
    if (!clean) return "";
    return foundry.applications.ux.TextEditor.implementation.enrichHTML(clean, {
        secrets: isGM(),
    });
}

/** A rich text field made by `createRichTextEditor`. */
export interface RichTextEditorHandle {
    readonly element: HTMLElement;
    /**
     * Remove the field and destroy its ProseMirror view: now, or, if it's
     * still starting, once it has started. No more `onChange` calls.
     */
    destroy(): void;
}

/**
 * Foundry's ProseMirror editor (`<prose-mirror>`, always active) for `value`.
 * `onChange` gets the HTML after every edit, so the surrounding form can save
 * without the editor's own save button.
 */
export function createRichTextEditor(
    name: string,
    value: string,
    onChange: (html: string) => void,
): RichTextEditorHandle {
    const { HTMLProseMirrorElement } = foundry.applications.elements;
    const { Plugin } = foundry.prosemirror.state;
    const { dom } = foundry.prosemirror;
    // The element writes its value into the DOM before ProseMirror parses it.
    const editor = HTMLProseMirrorElement.create({
        name,
        value: cleanHTML(value),
        toggled: false,
        collaborate: false,
    });
    let last = editor.value;
    let destroyed = false;
    const emit = (html: string) => {
        if (destroyed || html === last) return;
        last = html;
        onChange(html);
    };
    // Menu commands change the document without DOM input events, so watch the editor state.
    editor.addEventListener("plugins", (event) => {
        const plugins = (event as CustomEvent<Record<string, object>>).detail;
        plugins.downtimeChanges = new Plugin({
            view: () => ({
                update(view, previous) {
                    if (!view.state.doc.eq(previous.doc))
                        emit(dom.serializeString(view.state.doc.content));
                },
            }),
        });
    });
    // The HTML source view edits a textarea; `value` reads it while it's open.
    editor.addEventListener("input", () => emit(editor.value));
    editor.addEventListener("change", () => emit(editor.value));
    // ProseMirror starts asynchronously ("open" once it has). Removed before
    // then, the element had nothing to destroy, and the view is built anyway.
    editor.addEventListener("open", () => {
        if (destroyed) tearDown(editor);
    });
    return {
        element: editor,
        destroy() {
            if (destroyed) return;
            destroyed = true;
            // Removing an active editor saves it and destroys its view.
            editor.remove();
        },
    };
}

/**
 * Destroy the view of an editor that started after it was removed: attach
 * it for a moment, so removing it runs the element's own teardown.
 */
function tearDown(editor: HTMLElement) {
    const parking = document.createElement("div");
    parking.hidden = true;
    document.body.append(parking);
    parking.append(editor);
    parking.remove();
}
