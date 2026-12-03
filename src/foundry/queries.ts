/**
 * Queries (`CONFIG.queries`): ask another user's client to run a handler and
 * reply. The sender comes from Foundry's query context, not the payload.
 */

import { asUser, type User, userDocument } from "./users";

/** `timeoutMs`: how long the sender waits for the reply, if it set a limit. */
export type QueryHandler = (
    data: unknown,
    sender: User,
    timeoutMs: number | null,
) => Promise<unknown>;

export function registerQuery(name: string, handler: QueryHandler): void {
    CONFIG.queries[name] = (
        data: unknown,
        { user, timeout }: { user: Foundry.latest.User; timeout?: number },
    ) =>
        handler(
            data,
            asUser(user),
            typeof timeout === "number" ? timeout : null,
        );
}

export function sendQuery<T>(
    user: User,
    name: string,
    data: unknown,
    timeoutMs: number,
): Promise<T> {
    return userDocument(user).query(name, data, {
        timeout: timeoutMs,
    }) as Promise<T>;
}
