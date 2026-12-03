/** The command executor's view of actors (ActorLookup), backed by Foundry. */
import { actorRollData, actorView } from "../dnd5e/actors";
import { actorFromUuid, isOwnedBy, playerOwnerIds } from "../foundry/actors";
import type { ActorLookup } from "../types/commands";

export const foundryActors: ActorLookup = {
    exists: async (uuid) => (await actorFromUuid(uuid)) !== null,
    name: async (uuid) => (await actorFromUuid(uuid))?.name ?? null,
    isOwner: async (uuid, userId) => {
        const actor = await actorFromUuid(uuid);
        return !!actor && isOwnedBy(actor, userId);
    },
    view: async (uuid) => {
        const actor = await actorFromUuid(uuid);
        return actor ? actorView(actor) : null;
    },
    rollData: async (uuid) => {
        const actor = await actorFromUuid(uuid);
        return actor ? actorRollData(actor) : {};
    },
};

/**
 * The user is the only player who owns the actor. Without a GM online, only
 * then may they change its downtimes on their own client: co-owners' clients
 * would each read and write the same data at once.
 */
export async function isSoleOwner(
    actorUuid: string,
    userId: string,
): Promise<boolean> {
    const actor = await actorFromUuid(actorUuid);
    if (!actor) return false;
    const owners = playerOwnerIds(actor);
    return owners.length === 1 && owners[0] === userId;
}
