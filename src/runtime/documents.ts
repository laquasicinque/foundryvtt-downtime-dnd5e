/** The command executor's view of documents (DocumentLookup), backed by Foundry. */
import {
    isReadOnly,
    entryByUuid,
    type SavedEntry,
} from "../foundry/compendiums";
import { documentsMadeFor, hiddenFromUser } from "../foundry/documents";
import { allowsActorItems, findMacro } from "../foundry/macros";
import { localize } from "../foundry/i18n";
import { randomId } from "../foundry/utils";
import { readEntry, type SavedDowntime } from "../model/storage/compendium";
import type { DocumentLookup } from "../types/commands";
import { documentOrigin } from "./effects";

/** The downtime saved in an entry; null if there's none, or it can't be read whole. */
export const readSaved = (entry: SavedEntry): SavedDowntime | null =>
    readEntry(entry, { randomId, t: localize });

export const foundryDocuments: DocumentLookup = {
    hiddenFrom: hiddenFromUser,
    madeFor: (uuids, cause) =>
        documentsMadeFor(
            uuids,
            documentOrigin(cause),
            cause.store.kind === "ACTOR" ? cause.store.actorUuid : null,
        ),
    macroAllowsActorItems: async (uuid) => {
        try {
            const macro = await findMacro(uuid);
            return !!macro && allowsActorItems(macro);
        } catch {
            // Not a uuid.
            return false;
        }
    },
    savedDowntime: async (uuid) => {
        const entry = await entryByUuid(uuid);
        const saved = entry && readSaved(entry);
        return saved && { ...saved, modifiedTime: entry.modifiedTime };
    },
    playerMayAdd: async (uuid, userId) => {
        const entry = await entryByUuid(uuid);
        return !!entry?.pack && isReadOnly(entry.pack, userId);
    },
};
