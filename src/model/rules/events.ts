import type {
    HistoryEventData,
    HistoryEventKind,
    ProgressEventData,
} from "../../types/data";

/** Events that change progress, i.e. the entries of the revert stack. */
export const PROGRESS_EVENT_KINDS = [
    "METHOD",
    "ADJUST",
    "SET",
    "LEGACY",
] as const satisfies readonly HistoryEventKind[];

export function isProgressEvent(
    event: HistoryEventData,
): event is ProgressEventData {
    return (PROGRESS_EVENT_KINDS as readonly string[]).includes(event.kind);
}

/**
 * A SET recorded by the GM's edit of the item (reason BOUNDS). It goes with
 * the edit, so it isn't reverted on its own: see `latestProgressEvent`.
 */
export function isEditSet(event: HistoryEventData): boolean {
    return event.kind === "SET" && event.reason === "BOUNDS";
}
