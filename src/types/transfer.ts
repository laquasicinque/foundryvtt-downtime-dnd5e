export type TransferMode = "MOVE" | "COPY";

export type ReferenceChoice =
    /** Transfer the other item along (OUTGOING: same mode; INCOMING: move it too). */
    | "INCLUDE"
    /** OUTGOING on MOVE: leave it, put a copy in the destination. */
    | "COPY_DEPENDENCY"
    /** Delete the requirement / action holding the reference. */
    | "REMOVE"
    /** Leave it as it is; it won't resolve (requirement unmet, adjustment fails). */
    | "KEEP";

export interface TransferChoices {
    references?: Record<string, ReferenceChoice>;
    recipients?: Record<string, "SWITCH" | "KEEP">;
    categories?: Record<string, "CREATE" | "UNCATEGORISED">;
    /**
     * The destination category for the selected items (where they were
     * dropped; null: uncategorised). Ignored unless the destination has it;
     * items brought along still go by category name.
     */
    categoryId?: string | null;
}

/** Where a dropped item goes in the destination store. */
export interface TransferPlacement {
    /** null: uncategorised. */
    categoryId: string | null;
    /** The item it's put before; null: at the end. */
    beforeId: string | null;
}
