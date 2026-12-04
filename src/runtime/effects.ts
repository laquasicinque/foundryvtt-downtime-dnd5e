/**
 * Foundry side effects of milestone actions and reverts. Run on the GM.
 */
import type { ActionEffects, ActionExecutionContext } from "../types/commands";
import type { ActionCause } from "../types/data";
import { actorFromUuid, hasPlayerOwner } from "../foundry/actors";
import {
    createChatMessage,
    createChatMessageOnce,
    gmUserIds,
    speakerFor,
} from "../foundry/chat";
import {
    createEmbedded,
    createEmbeddedOnce,
    deleteByUuids,
    deleteMadeFor,
    documentData,
    remarkMadeFor,
    type DocumentOrigin,
} from "../foundry/documents";
import { localizeText } from "../foundry/i18n";
import { Logger } from "../foundry/Logger";
import { executeMacro, findMacro, isTrustedMacro } from "../foundry/macros";
import { getSetting } from "../foundry/settings";
import { currentUser } from "../foundry/users";
import { escapeHTML as escape, setProperty } from "../foundry/utils";
import { CONSTANTS } from "../constants";
import { CommandError, localized } from "../model/commands/CommandError";
import { deriveState } from "../model/rules/derive";
import { storeKey } from "../model/storage/stores";

async function sourceDocument(uuid: string) {
    const source = await documentData(uuid);
    // Kept as keys: the result is stored in history and read in each viewer's language.
    if (!source)
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Effect.SourceNotFound", { uuid }),
        );
    return source;
}

async function requireActor(uuid: string) {
    const actor = await actorFromUuid(uuid);
    if (!actor)
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Effect.ActorNotFound", { uuid }),
        );
    return actor;
}

/** How a document records the milestone action that made it. */
export const documentOrigin = (cause: ActionCause): DocumentOrigin => ({
    store: storeKey(cause.store),
    item: cause.itemId,
    event: cause.milestoneEventId,
    action: cause.actionId,
});

/** Create on the actor, marked with `cause`; with `documentId`, only once (see ActionEffects). */
async function createOn(
    actor: unknown,
    type: "Item" | "ActiveEffect",
    data: object,
    documentId: string | undefined,
    cause: ActionCause | undefined,
): Promise<string[]> {
    const origin = cause && documentOrigin(cause);
    const created =
        documentId === undefined
            ? await createEmbedded(actor, type, [data], origin)
            : await createEmbeddedOnce(actor, type, data, documentId, origin);
    // Never adopt (and so later delete on a revert) a document this didn't make.
    if (!created)
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Effect.DocumentIdTaken", {
                id: documentId ?? "",
            }),
        );
    // Foundry skipped it (a hook vetoed it, or its data doesn't validate):
    // the action failed, rather than applied with nothing made.
    if (created.length === 0)
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Error.StoreWriteSkipped"),
        );
    return created;
}

/** Unknown actors count as player-owned (announced to everyone). */
async function isPlayerOwned(actorUuid: string): Promise<boolean> {
    const actor = await actorFromUuid(actorUuid);
    return actor ? hasPlayerOwner(actor) : true;
}

async function whisperFor(
    audience: "WORLD_DEFAULT" | "PUBLIC" | "GM",
    ctx: ActionExecutionContext,
): Promise<string[] | null | false> {
    if (audience === "GM" || getSetting("gmOnlyMode")) return gmUserIds();
    if (audience === "PUBLIC") return null;

    // WORLD_DEFAULT: the V1 `announceCompletionFor` rule, by the acting actor.
    const actorUuid =
        ctx.triggeringActorUuid ??
        (ctx.store.kind === "ACTOR" ? ctx.store.actorUuid : null);
    const isPc = actorUuid ? await isPlayerOwned(actorUuid) : true;
    switch (getSetting("announceCompletionFor")) {
        case "none":
            return false;
        case "pc":
            return isPc ? null : false;
        case "npc":
            return isPc ? false : null;
        default:
            return null;
    }
}

export const foundryEffects: ActionEffects = {
    async grantItem(sourceUuid, quantity, actorUuid, documentId, cause) {
        const actor = await requireActor(actorUuid);
        const source = await sourceDocument(sourceUuid);
        if (source.documentName !== "Item")
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.NotAnItem", {
                    uuid: sourceUuid,
                }),
            );
        const { data } = source;
        delete data._id;
        const system = data.system as { quantity?: number } | undefined;
        if (quantity >= 1 && typeof system?.quantity === "number")
            system.quantity = quantity;
        setProperty(data, "_stats.compendiumSource", sourceUuid);
        return createOn(actor, "Item", data, documentId, cause);
    },

    async applyEffect(sourceUuid, actorUuid, documentId, cause) {
        const actor = await requireActor(actorUuid);
        const source = await sourceDocument(sourceUuid);
        if (source.documentName !== "ActiveEffect")
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.NotAnEffect", {
                    uuid: sourceUuid,
                }),
            );
        const { data } = source;
        delete data._id;
        data.origin = sourceUuid;
        return createOn(actor, "ActiveEffect", data, documentId, cause);
    },

    async announce(message, audience, ctx, messageId) {
        const whisper = await whisperFor(audience, ctx);
        if (whisper === false) return;
        const actorUuid =
            ctx.triggeringActorUuid ??
            (ctx.store.kind === "ACTOR" ? ctx.store.actorUuid : null);
        const actor = actorUuid ? await actorFromUuid(actorUuid) : null;
        const milestone = ctx.item.milestones.find(
            (m) => m.id === ctx.milestoneId,
        );
        const vars = {
            actor: actor?.name ?? "",
            item: ctx.item.name,
            milestone: milestone?.label ?? "",
        };
        // The default text is kept as a key so each viewer reads it in their own language.
        const announcement =
            message === null
                ? localized(
                      milestone?.label
                          ? "downtime-dnd5e.V3.MilestoneReached"
                          : "downtime-dnd5e.V3.ItemCompleted",
                      vars,
                  )
                : null;
        const text = message ?? localizeText(announcement);
        // Mirrors the V1 completion card.
        const content = `<div class="dnd5e chat-card item-card">
  <header class="card-header flexrow"><h3 class="item-name">${escape(ctx.item.name)}</h3></header>
  <div class="card-content">${escape(text)}</div>
</div>`;
        const data = {
            content,
            speaker: actor ? speakerFor(actor) : undefined,
            ...(whisper && { whisper }),
            ...(announcement && {
                flags: { [CONSTANTS.MODULE_ID]: { announcement } },
            }),
        };
        if (messageId === undefined) await createChatMessage(data);
        else await createChatMessageOnce(data, messageId);
    },

    async runMacro(macroUuid, ctx) {
        const macro = await findMacro(macroUuid);
        if (!macro)
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.MacroNotFound", {
                    uuid: macroUuid,
                }),
            );
        // Runs as the GM: never code a player wrote (an actor's store, which
        // its owners can change, may name any macro).
        if (!isTrustedMacro(macro))
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.MacroUntrusted", {
                    name: macro.name,
                }),
            );
        const actorUuid =
            ctx.triggeringActorUuid ??
            (ctx.store.kind === "ACTOR" ? ctx.store.actorUuid : null);
        const actor = actorUuid ? await actorFromUuid(actorUuid) : null;
        const scope: Record<string, unknown> = {
            actor: actor ?? undefined,
            downtime: {
                item: structuredClone(ctx.item),
                state: deriveState(ctx.item),
                store: structuredClone(ctx.store),
                milestoneId: ctx.milestoneId,
                milestone: structuredClone(
                    ctx.item.milestones.find((m) => m.id === ctx.milestoneId) ??
                        null,
                ),
                action: structuredClone(ctx.action),
                actor,
                user: currentUser(),
                undo: ctx.undo,
            },
        };
        await executeMacro(macro, scope);
    },

    async deleteDocuments(uuids, createdFor) {
        // What this command just made.
        if (!createdFor) {
            const refused = await deleteByUuids(uuids);
            if (refused.length === 0) return;
            Logger.warn(
                `Foundry skipped deleting documents (a hook vetoed it): ${refused.join(", ")}`,
            );
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.DeleteRefused", {
                    uuids: refused.join(", "),
                }),
            );
        }
        // An actor's store is its owners' to write. The world store is the
        // GM's own, but its history may have come from an actor's (moved
        // there): even there, only what's marked as made by this module.
        const world = createdFor.store.kind === "WORLD";
        const { kept, refused } = await deleteMadeFor(
            uuids,
            documentOrigin(createdFor),
            createdFor.store.kind === "ACTOR"
                ? createdFor.store.actorUuid
                : null,
            world,
        );
        if (kept.length > 0)
            Logger.warn(
                `Revert: kept documents the milestone being reverted didn't make: ${kept.join(", ")}`,
            );
        if (refused.length > 0)
            Logger.warn(
                `Revert: Foundry skipped deleting documents (a hook vetoed it): ${refused.join(", ")}`,
            );
        if (kept.length > 0 && refused.length > 0)
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.KeptAndRefusedDocuments", {
                    kept: kept.join(", "),
                    refused: refused.join(", "),
                }),
            );
        if (kept.length > 0)
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.KeptDocuments", {
                    uuids: kept.join(", "),
                }),
            );
        if (refused.length > 0)
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Effect.DeleteRefused", {
                    uuids: refused.join(", "),
                }),
            );
    },

    async remarkDocuments(uuids, from, to) {
        const refused = await remarkMadeFor(
            uuids,
            documentOrigin(from),
            documentOrigin(to),
            from.store.kind === "ACTOR" ? from.store.actorUuid : null,
        );
        if (refused.length === 0) return;
        Logger.warn(
            `Move: Foundry skipped marking documents as made by the moved item (a hook vetoed it): ${refused.join(", ")}`,
        );
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Effect.RemarkRefused", {
                uuids: refused.join(", "),
            }),
        );
    },
};
