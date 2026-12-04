/**
 * Rich text written by users (tracked item descriptions). It can come from
 * actor flags, which a player who owns the actor can write directly and the
 * server doesn't clean, so it's always cleaned before it reaches the DOM.
 */
import { actorDocument, actorFromUuid } from "./actors";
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
 * would run. `actorUuid`: the actor the text belongs to (an actor store's),
 * which relative links and inline rolls' `@` references resolve against.
 */
export async function enrichRichText(
    raw: string,
    actorUuid: string | null = null,
): Promise<string> {
    const clean = cleanHTML(raw);
    if (!clean) return "";
    const actor = actorUuid ? await actorFromUuid(actorUuid) : null;
    const relativeTo = actor ? actorDocument(actor) : null;
    return foundry.applications.ux.TextEditor.implementation.enrichHTML(clean, {
        secrets: isGM(),
        ...(relativeTo && { relativeTo, rollData: relativeTo.getRollData() }),
    });
}

/** A rich text field made by `createRichTextEditor`. */
export interface RichTextEditorHandle {
    readonly element: HTMLElement;
    /**
     * The field's current HTML, the HTML source view's included (that view
     * reports its edits only when it loses focus), passed to `onChange` first
     * if it hasn't been. The value it was made with until something's edited.
     */
    flush(): string;
    /**
     * Remove the field and destroy its ProseMirror view: now, or, if it's
     * still starting, once it has started. No more `onChange` calls (`flush`
     * first to keep the latest edits).
     */
    destroy(): void;
}

/**
 * Foundry's ProseMirror editor (`<prose-mirror>`, always active) for `value`.
 * `onChange` gets the HTML after every edit (in the HTML source view, once it
 * loses focus), so the surrounding form can save without the editor's own
 * save button; `flush` before saving.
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
    /** The running ProseMirror view, and its document as it started. */
    let view: Foundry.latest.ProseMirrorEditorView | null = null;
    let initial: Foundry.latest.ProseMirrorNode | null = null;
    let last = value;
    let destroyed = false;
    // Unedited, the value stays as it was rather than as ProseMirror writes it.
    const htmlOf = (doc: Foundry.latest.ProseMirrorNode) =>
        initial && doc.eq(initial) ? value : dom.serializeString(doc.content);
    /**
     * The current HTML. The HTML source view (`<code-mirror managed>`) fires
     * no events of its own, and ProseMirror's document only takes its text
     * when it closes, so it's read (and parsed, as closing it would) directly.
     */
    const read = (): string => {
        if (!view) return last;
        const source = editor.querySelector<HTMLElement & { value: string }>(
            ":scope > .source-editor",
        );
        return htmlOf(source ? dom.parseString(source.value) : view.state.doc);
    };
    const emit = (html: string) => {
        if (destroyed || html === last) return;
        last = html;
        onChange(html);
    };
    // Menu commands change the document without DOM input events, so watch the editor state.
    editor.addEventListener("plugins", (event) => {
        const plugins = (event as CustomEvent<Record<string, object>>).detail;
        plugins.downtimeChanges = new Plugin({
            view: (started) => {
                view = started;
                initial ??= started.state.doc;
                return {
                    update(updated, previous) {
                        if (!updated.state.doc.eq(previous.doc))
                            emit(htmlOf(updated.state.doc));
                    },
                    destroy() {
                        view = null;
                    },
                };
            },
        });
    });
    // Source view edits (typing, paste, tab) arrive once focus leaves it, or on `flush`.
    editor.addEventListener("focusout", () => emit(read()));
    editor.addEventListener("change", () => emit(read()));
    // ProseMirror starts asynchronously ("open" once it has). Removed before
    // then, the element had nothing to destroy, and the view is built anyway.
    editor.addEventListener("open", () => {
        if (destroyed) tearDown(editor);
    });
    return {
        element: editor,
        flush() {
            emit(read());
            return last;
        },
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
