/** What the command executor needs from its host: effects, actor lookups, formulas, the clock. */
import type {
    ActionCause,
    Id,
    MilestoneAction,
    StoreRef,
    TrackedItemData,
} from "../data";
import type { SavedDowntime } from "../../model/storage/compendium";
import type { ActorView } from "../actors";
import type { FormulaEvaluator } from "../rolls";
import type { Translate } from "../i18n";
import type { StoreBackend } from "./backend";

/** The verified sender (from the query context, never from the payload). */
export interface CommandUser {
    id: string;
    name: string;
    isGM: boolean;
}

export interface ActionExecutionContext {
    store: StoreRef;
    item: TrackedItemData;
    milestoneId: Id;
    /** null: an undo macro for an action since removed from the milestone. */
    action: MilestoneAction | null;
    /** Acting actor of the progress change that fired the milestone. */
    triggeringActorUuid: string | null;
}

/** Foundry side effects of milestone actions and reverts. */
export interface ActionEffects {
    /**
     * Returns the uuids of created documents. With `documentId`, the
     * document is created with that id, or found if it already exists
     * (the same command applied twice creates it once). `cause` is marked
     * on the document, so a revert deletes only what that action made.
     */
    grantItem(
        sourceUuid: string,
        quantity: number,
        actorUuid: string,
        documentId?: string,
        cause?: ActionCause,
    ): Promise<string[]>;
    applyEffect(
        sourceUuid: string,
        actorUuid: string,
        documentId?: string,
        cause?: ActionCause,
    ): Promise<string[]>;
    /** With `messageId`, a message with that id is posted once. */
    announce(
        message: string | null,
        audience: "WORLD_DEFAULT" | "PUBLIC" | "GM",
        ctx: ActionExecutionContext,
        messageId?: string,
    ): Promise<void>;
    runMacro(
        macroUuid: string,
        ctx: ActionExecutionContext & { undo: boolean },
    ): Promise<void>;
    /**
     * Delete documents. With `createdFor` (a revert), only embedded
     * documents marked as made by that action, or older ones made by this
     * module: for an actor's store, on its own actor (the store is flags
     * the actor's owners can write, so its history may name anything); for
     * the world store, anywhere (its history may still have come from an
     * actor's store, moved there). Without `createdFor`: what the command
     * itself just made. Throws, after deleting the rest, if it kept any
     * (or Foundry skipped any: a hook may veto a delete).
     */
    deleteDocuments(uuids: string[], createdFor?: ActionCause): Promise<void>;
    /**
     * The item an action belongs to moved: documents marked as made by
     * `from` are marked as made by `to`, so a revert where it is now still
     * deletes them. Others are left alone. Throws, after marking the rest,
     * if Foundry skipped any.
     */
    remarkDocuments(
        uuids: string[],
        from: ActionCause,
        to: ActionCause,
    ): Promise<void>;
}

/** Async: actors may have to be loaded from a compendium. */
export interface ActorLookup {
    exists(uuid: string): Promise<boolean>;
    name(uuid: string): Promise<string | null>;
    isOwner(uuid: string, userId: string): Promise<boolean>;
    view(uuid: string): Promise<ActorView | null>;
    rollData(uuid: string): Promise<Record<string, unknown>>;
}

/**
 * What the GM checks about documents named by downtime config or history
 * an actor's owners can write. Async: compendium content may have to be
 * loaded.
 */
export interface DocumentLookup {
    /**
     * The document exists and the user can't observe it (compendium
     * content: through its pack), so the GM would read it for them. False
     * if it doesn't exist (an action using it fails anyway).
     */
    hiddenFrom(uuid: string, userId: string): Promise<boolean>;
    /**
     * Those of `uuids` that are embedded documents marked as made by
     * `cause` (or, made before causes were marked, made by this module
     * inside the actor of `cause`'s store).
     */
    madeFor(uuids: string[], cause: ActionCause): Promise<string[]>;
    /**
     * The macro may run as the GM for a player's change to an actor's
     * items without a GM's approval: one a GM made and no player owns,
     * marked by its editors to allow it (see `isTrustedMacro`).
     */
    macroAllowsActorItems(uuid: string): Promise<boolean>;
    /** The downtime saved in a journal entry, or null if there's none or it can't be read. */
    savedDowntime(
        uuid: string,
    ): Promise<(SavedDowntime & { modifiedTime: number | null }) | null>;
    /**
     * A player may add the downtime saved in this entry themselves: it's in
     * a compendium they can open but not edit, so a GM offers it to them.
     */
    playerMayAdd(uuid: string, userId: string): Promise<boolean>;
}

export interface CommandEnv {
    stores: StoreBackend;
    effects: ActionEffects;
    actors: ActorLookup;
    documents: DocumentLookup;
    evaluateFormula: FormulaEvaluator;
    /** World setting `milestoneApprovalDefault`. */
    approvalDefault: () => "AUTO" | "GM";
    now: () => number;
    randomId: () => string;
    t: Translate;
    /**
     * Set when a player runs the command on their own client because no GM is
     * online. Actions that reach beyond the item then wait for GM approval.
     */
    withoutGM?: boolean;
    /**
     * Items whose milestone macros or announcements are still running (by
     * `${storeKey}/${itemId}`, with how many commands' worth), shared by
     * every command on this client: they run after their command, outside
     * the command queue, and a revert or move of such an item is refused
     * until they've run and their failures are recorded (a few minutes at
     * most).
     */
    followUpsRunning?: Map<string, number>;
}
