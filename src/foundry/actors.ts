type Actor5e = Dnd5e.latest.Actor;

declare const brand: unique symbol;

export interface Actor {
    readonly uuid: string;
    readonly name: string;
    readonly [brand]: "Actor";
}

export function actorDocument(actor: Actor): Actor5e {
    return actor as unknown as Actor5e;
}

export function asActor(document: Foundry.latest.Actor): Actor {
    return document as unknown as Actor;
}

const asActorOrNull = (document: Foundry.latest.Actor | null | undefined) =>
    document ? asActor(document) : null;

function actorOrNull(value: unknown): Actor | null {
    return value instanceof dnd5e.documents.Actor5e ? asActor(value) : null;
}

export async function actorFromUuid(uuid: string): Promise<Actor | null> {
    try {
        return actorOrNull(await fromUuid(uuid));
    } catch {
        return null;
    }
}

export function actorFromUuidSync(uuid: string): Actor | null {
    try {
        return actorOrNull(fromUuidSync(uuid));
    } catch {
        return null;
    }
}

export function actorById(id: string): Actor | null {
    return asActorOrNull(game.actors.get(id));
}

export function actorByName(name: string): Actor | null {
    return asActorOrNull(game.actors.getName(name));
}

export async function findActor(key: string): Promise<Actor | null> {
    return (await actorFromUuid(key)) ?? actorById(key) ?? actorByName(key);
}

export function findActorSync(key: string): Actor | null {
    return actorFromUuidSync(key) ?? actorById(key) ?? actorByName(key);
}

export function isActor(value: unknown): value is Actor {
    return value instanceof foundry.documents.Actor;
}

export function worldActors(): Actor[] {
    return [...game.actors].map(asActor);
}

export function unlinkedTokenActors(): Actor[] {
    return [...game.scenes].flatMap((scene) =>
        [...scene.tokens].flatMap((token) =>
            !token.actorLink && token.actor ? [asActor(token.actor)] : [],
        ),
    );
}

export function isTokenActor(actor: Actor): boolean {
    return actorDocument(actor).isToken;
}

export function baseActor(actor: Actor): Actor | null {
    const doc = actorDocument(actor);
    return doc.isToken ? actorById(doc.id!) : actor;
}

export function actorFlags(
    actor: Actor,
    scope: string,
): Record<string, unknown> | undefined {
    const flags = actorDocument(actor).flags as Record<string, unknown>;
    return flags[scope] as Record<string, unknown> | undefined;
}

export function ownActorFlags(
    actor: Actor,
    scope: string,
): Record<string, unknown> | undefined {
    const doc = actorDocument(actor);
    const flags = (doc.isToken ? doc.token?.delta?.flags : doc.flags) as
        | Record<string, unknown>
        | undefined;
    return flags?.[scope] as Record<string, unknown> | undefined;
}

export function hasPlayerOwner(actor: Actor): boolean {
    return actorDocument(actor).hasPlayerOwner;
}

export function isOwnedByCurrentUser(actor: Actor): boolean {
    return actorDocument(actor).isOwner;
}

export function playerOwnerIds(actor: Actor): string[] {
    const doc = actorDocument(actor);
    return game.users.contents
        .filter((user) => !user.isGM && doc.testUserPermission(user, "OWNER"))
        .map((user) => user.id!);
}

export function isOwnedBy(actor: Actor, userId: string): boolean {
    const user = game.users.get(userId);
    return !!user && actorDocument(actor).testUserPermission(user, "OWNER");
}
