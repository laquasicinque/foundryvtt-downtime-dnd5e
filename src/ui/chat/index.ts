/**
 * Chat card wiring: renders the live part of downtime cards,
 * handles their buttons, and re-renders visible cards when downtime data
 * changes.
 */
import { CONSTANTS } from "../../constants";
import {
    type ChatMessage,
    chatMessageById,
    messageFlags,
} from "../../foundry/chat";
import {
    touchesActor,
    touchesJournal,
    updateTouchesFlags,
} from "../../foundry/documents";
import { onHook } from "../../foundry/hooks";
import { localizeText } from "../../foundry/i18n";
import { isStoredText } from "../../model/storage/normalize/fields";
import { isGM } from "../../foundry/users";
import { getTrackedItem } from "../../runtime/api";
import { getWorldJournal } from "../../runtime/stores";
import type { StoreRef } from "../../types/data";
import { revertLatest } from "../actions";
import { resolveApproval } from "../approvals";
import { openHistory } from "../history/HistoryApp";
import { CombinedCardPresenter } from "./CombinedCardPresenter";
import {
    chatPresenter,
    setChatPresenter,
    type ChatCardRef,
} from "../../runtime/chatPresenter";

/** The card ref on a message, if it's a downtime card. */
function cardRef(message: ChatMessage | null): ChatCardRef | null {
    const ref = message
        ? (messageFlags(message, CONSTANTS.MODULE_ID)?.card as
              | ChatCardRef
              | undefined)
        : undefined;
    return ref && ref.store && ref.itemId && ref.eventId ? ref : null;
}

async function onClick(event: MouseEvent, ref: ChatCardRef) {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>(
        "[data-dt-action]",
    );
    if (!button || !isGM()) return;
    event.preventDefault();
    event.stopPropagation();
    const item = await getTrackedItem(ref.store, ref.itemId);
    if (!item) return;
    button.disabled = true;
    try {
        switch (button.dataset.dtAction) {
            case "approve":
            case "reject":
                await resolveApproval(
                    item,
                    button.dataset.milestoneEvent!,
                    button.dataset.actionId!,
                    button.dataset.dtAction === "approve",
                );
                break;
            case "revert":
                // This card's change, only while it's still the latest.
                await revertLatest(item, ref.eventId);
                break;
            case "history":
                openHistory(item);
                break;
        }
    } finally {
        button.disabled = false;
    }
}

async function renderLive(element: HTMLElement, ref: ChatCardRef) {
    try {
        await chatPresenter().renderLive(element, ref);
    } catch {
        // Leave the stored content; the card still reads as of the use.
    }
}

/** A changed document is (part of) the store's actor, or a world journal page. */
function touchesStore(
    doc: unknown,
    store: StoreRef,
    journalId: string | null,
): boolean {
    // Card refs come from message flags: check the shape.
    if (store.kind === "WORLD")
        return journalId !== null && touchesJournal(doc, journalId);
    return (
        typeof store.actorUuid === "string" &&
        touchesActor(doc, store.actorUuid)
    );
}

/**
 * Re-render the live part of the downtime cards in the DOM (chat log, popout,
 * notifications) whose store one of `changed` belongs to; with
 * `worldChanged`, every world store card.
 */
function refreshVisibleCards(
    changed: readonly unknown[],
    worldChanged: boolean,
) {
    const journalId = getWorldJournal()?.id ?? null;
    for (const element of document.querySelectorAll<HTMLElement>(
        ".chat-message[data-message-id]",
    )) {
        if (!element.querySelector(".downtime-dnd5e-card")) continue;
        const ref = cardRef(chatMessageById(element.dataset.messageId!));
        if (
            ref &&
            ((worldChanged && ref.store.kind === "WORLD") ||
                changed.some((doc) => touchesStore(doc, ref.store, journalId)))
        )
            void renderLive(element, ref);
    }
}

/** Cards show only the stores' data (module flags, journal pages) and actor names. */
const ACTOR_HOOKS = ["updateActor", "updateActorDelta", "updateToken"] as const;
const JOURNAL_HOOKS = [
    // The world journal itself: deleted, or created (restoring from V1).
    "createJournalEntry",
    "updateJournalEntry",
    "deleteJournalEntry",
    "createJournalEntryPage",
    "updateJournalEntryPage",
    "deleteJournalEntryPage",
] as const;

/** Call from `init` (V3 only). */
export function registerChatCards() {
    setChatPresenter(new CombinedCardPresenter());

    onHook("renderChatMessageHTML", (message, html) => {
        // Milestone announcements: shown in the viewer's language.
        const announcement = messageFlags(
            message,
            CONSTANTS.MODULE_ID,
        )?.announcement;
        const content = html.querySelector(".card-content");
        if (isStoredText(announcement) && content)
            content.textContent = localizeText(announcement);

        const ref = cardRef(message);
        if (!ref || !html.querySelector(".downtime-dnd5e-card")) return;
        void renderLive(html, ref);
        html.addEventListener("click", (event) => void onClick(event, ref));
    });

    let pending: number | null = null;
    /** Documents changed since the last refresh. */
    const changed: unknown[] = [];
    /** Whether the world journal was replaced or deleted since then. */
    let worldChanged = false;
    const schedule = (doc: unknown) => {
        changed.push(doc);
        if (pending !== null) return;
        pending = window.setTimeout(() => {
            pending = null;
            const world = worldChanged;
            worldChanged = false;
            refreshVisibleCards(changed.splice(0), world);
        }, 50);
    };
    for (const hook of ACTOR_HOOKS)
        onHook(hook, (doc: unknown, changes?: unknown) => {
            if (updateTouchesFlags(changes, CONSTANTS.MODULE_ID)) schedule(doc);
        });
    // The journal last seen as the world's: its deletion, or another one
    // taking over, changes every world card (as StoreState's watch does).
    let knownJournal: string | null = null;
    for (const hook of JOURNAL_HOOKS)
        onHook(hook, (doc: unknown) => {
            const current = getWorldJournal()?.id ?? null;
            if (
                current !== knownJournal ||
                (knownJournal !== null && touchesJournal(doc, knownJournal))
            )
                worldChanged = true;
            knownJournal = current;
            schedule(doc);
        });
}
