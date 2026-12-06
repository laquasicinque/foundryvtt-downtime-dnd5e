/** The command executor's view of documents (DocumentLookup), backed by Foundry. */
import { documentsMadeFor, hiddenFromUser } from "../foundry/documents";
import { allowsActorItems, findMacro } from "../foundry/macros";
import type { DocumentLookup } from "../types/commands";
import { documentOrigin } from "./effects";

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
};
