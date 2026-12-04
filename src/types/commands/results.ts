/** What the GM sends back for a command. */
import type { Id, ItemLocation } from "../data";
import type { LocalizedText } from "../i18n";

export type CommandErrorCode =
    | "INVALID"
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "LOCKED"
    | "UNAVAILABLE"
    | "BLOCKED"
    | "NO_GM"
    | "FAILED";

export interface CommandSuccess {
    ok: true;
    /** Items written by this command (including chained effects). */
    changed: ItemLocation[];
    /** Events appended to the command's own item. */
    eventIds: Id[];
    /** CREATE_ITEM: the new item's id. */
    itemId?: Id;
    /** TRANSFER: source id → destination id of every transferred item. IMPORT_ITEMS: the renamed ones. */
    transferred?: Record<Id, Id>;
    /** IMPORT_ITEMS: how many items were added. */
    imported?: number;
    /** Follow-up effects that failed after the changes were saved (milestone macros, announcements, undo steps). */
    warnings?: (LocalizedText | string)[];
    /** The command had already been applied (same `commandId`); nothing was done again. */
    duplicate?: boolean;
}

export interface CommandFailure {
    ok: false;
    /** `message` is localized by whoever shows it (a key, or text that's already final). */
    error: {
        code: CommandErrorCode;
        message: LocalizedText | string;
        details?: unknown;
    };
    /** What it couldn't take back (documents it made that couldn't be deleted again). */
    warnings?: (LocalizedText | string)[];
}

export type CommandResult = CommandSuccess | CommandFailure;
