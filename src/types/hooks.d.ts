/**
 * Every hook this module calls or listens to, with the arguments it reads.
 * Used by the wrappers in `foundry/hooks`. Arguments that reach code outside
 * the compat layer use the layer's neutral types (`ChatMessage`,
 * `ActorSheet`, …); document hooks pass the document as `unknown`, for the
 * layer's `touchesActor`/`touchesJournal`.
 */
declare namespace Downtime {
    /** Document create/update/delete hooks; only the document is read. */
    type DocumentHook = (document: unknown, ...rest: unknown[]) => void;

    interface HookConfig {
        init: () => void;
        setup: () => void;
        ready: () => void | Promise<void>;
        renderJournalDirectory: (app: unknown, html: HTMLElement) => void;
        renderChatMessageHTML: (
            message: import("../foundry/chat").ChatMessage,
            html: HTMLElement,
        ) => void;
        /** A compendium's window (every kind of it, on every render). */
        renderCompendium: (app: unknown, element: HTMLElement) => void;
        renderCompendiumDirectory: (app: unknown, element: HTMLElement) => void;
        closeActorSheetV2: (sheet: object) => void;
        /** Another user connected or disconnected. */
        userConnected: (user: unknown, connected: boolean) => void;
        updateUser: DocumentHook;

        createActor: DocumentHook;
        updateActor: DocumentHook;
        deleteActor: DocumentHook;
        updateActorDelta: DocumentHook;
        createToken: DocumentHook;
        updateToken: DocumentHook;
        deleteToken: DocumentHook;
        createSetting: DocumentHook;
        updateSetting: DocumentHook;
        deleteSetting: DocumentHook;
        createItem: DocumentHook;
        updateItem: DocumentHook;
        deleteItem: DocumentHook;
        createActiveEffect: DocumentHook;
        updateActiveEffect: DocumentHook;
        deleteActiveEffect: DocumentHook;
        createJournalEntry: DocumentHook;
        updateJournalEntry: DocumentHook;
        deleteJournalEntry: DocumentHook;
        createJournalEntryPage: DocumentHook;
        updateJournalEntryPage: DocumentHook;
        deleteJournalEntryPage: DocumentHook;

        renderCharacterActorSheet: SheetRenderHook;
        renderNPCActorSheet: SheetRenderHook;

        "tidy5e-sheet.ready": (api: Tidy5e.Api) => void;
        "dnd5e.postRollConfiguration": (
            rolls: unknown[],
            /**
             * `subject`: the actor, activity or item the roll is for;
             * `downtimeDnd5eRoll`: the `RollMarker` we passed, if any.
             */
            config: { subject?: unknown; downtimeDnd5eRoll?: unknown },
            dialog: unknown,
            message: import("./rolls").RollMessageConfig,
        ) => void;

        "downtime-dnd5e.methodUsed": (
            item: TrackedItem,
            event: HistoryEvent,
        ) => void;
        "downtime-dnd5e.registerActivityAdapters": (
            registry: typeof import("../dnd5e/activityAdapters").activityAdapters,
        ) => void;
    }
}
