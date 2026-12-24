/**
 * GM relay: clients send commands to the active GM over
 * `CONFIG.queries`; the GM runs them one at a time.
 *
 * The sender's identity comes from the query context (verified by Foundry),
 * never from the payload.
 *
 * Every command carries a `commandId`, so one delivered twice (Foundry sends
 * a query to each client of the GM user) is applied once, as long as the
 * second client sees the first one's write. Known limitation: two clients
 * of the GM user can run it at the same moment; their writes then agree
 * (derived ids), but milestone macros run on both. A command whose sender
 * has stopped waiting is dropped before it starts. Milestone macros and
 * other follow-up effects run after the command, outside the queue, so a
 * macro can send commands of its own.
 */
import { CONSTANTS } from "../constants";
import {
    prepareCommand,
    recordFailedActions,
    type PreparedCommand,
} from "../model/commands/execute";
import { localized } from "../model/commands/CommandError";
import type { Command, CommandEnv, CommandResult } from "../types/commands";
import type { LocalizedText } from "../types/i18n";
import { QueueWaitTimeout, SerialQueue } from "../lib/SerialQueue";
import { evaluateFormula } from "../foundry/dice";
import { localize, localizeText } from "../foundry/i18n";
import { Logger } from "../foundry/Logger";
import { notifyWarn } from "../foundry/notifications";
import { registerQuery, sendQuery } from "../foundry/queries";
import { getSetting } from "../foundry/settings";
import { activeGM, currentUser, isActiveGM, type User } from "../foundry/users";
import { randomId } from "../foundry/utils";
import { foundryActors, isSoleOwner } from "./actors";
import { foundryDocuments } from "./documents";
import { foundryEffects } from "./effects";
import { foundryStores } from "./stores";

const QUERY = CONSTANTS.QUERIES.command;
const QUERY_TIMEOUT_MS = 30_000;
/** A relayed command's reply is due this long before its sender gives up. */
const REPLY_MARGIN_MS = 2_000;
/**
 * Time a relayed command gets to run: one that can't start at least this
 * long before its reply is due is dropped (Relay.Busy), so its sender never
 * gives up on it (and tries again, as a new command) while the GM is still
 * applying it.
 */
const RUN_BUDGET_MS = 10_000;

/** One queue for every command on this client (see SerialQueue for why one). */
const queue = new SerialQueue();

/** Items whose milestone macros and announcements are still running (see CommandEnv). */
const followUpsRunning = new Map<string, number>();

/** Run a job in the command queue, so no command runs alongside it (e.g. migration). */
export function runExclusive<T>(job: () => Promise<T>): Promise<T> {
    return queue.run(job);
}

function commandEnv(withoutGM = false): CommandEnv {
    return {
        stores: foundryStores,
        effects: foundryEffects,
        actors: foundryActors,
        documents: foundryDocuments,
        evaluateFormula: (formula, data) =>
            evaluateFormula(formula, data as Record<string, unknown>),
        approvalDefault: () =>
            getSetting(CONSTANTS.SETTINGS.milestoneApprovalDefault),
        now: () => Date.now(),
        randomId,
        t: localize,
        withoutGM,
        followUpsRunning,
    };
}

interface ExecuteOptions {
    /** A player's own client, with no GM online. */
    withoutGM?: boolean;
    /**
     * A relayed command: when its reply is due (a timestamp, before its
     * sender stops waiting). It's dropped if it can't start in time to run
     * by then (RUN_BUDGET_MS), and the reply goes then even if follow-up
     * effects are still running (without their warnings; the GM still sees
     * them).
     */
    replyBy?: number;
}

/**
 * Run a command through the queue, then its follow-up effects outside it.
 * Commands never wait forever: one that can't start in time is dropped.
 */
async function execute(
    command: unknown,
    user: User,
    { withoutGM = false, replyBy }: ExecuteOptions = {},
): Promise<CommandResult> {
    const relayed = replyBy !== undefined;
    const timeLeft = () =>
        relayed ? Math.max(0, replyBy - Date.now()) : QUERY_TIMEOUT_MS;
    const commandUser = { id: user.id, name: user.name, isGM: user.isGM };
    const env = commandEnv(withoutGM);
    let prepared: PreparedCommand;
    try {
        prepared = await queue.run(
            () => prepareCommand(command, commandUser, env),
            relayed ? Math.max(0, timeLeft() - RUN_BUDGET_MS) : timeLeft(),
        );
    } catch (error) {
        if (!(error instanceof QueueWaitTimeout)) throw error;
        return {
            ok: false,
            error: {
                code: "FAILED",
                message: localized("downtime-dnd5e.Relay.Busy"),
            },
        };
    }
    const { result, followUp } = prepared;
    // A command another user sent: the GM sees its failed follow-ups too.
    const followingUp = runFollowUps(followUp, env, relayed);
    const warnings = relayed
        ? await within(followingUp, timeLeft())
        : await followingUp;
    return result.ok && warnings && warnings.length > 0
        ? { ...result, warnings }
        : result;
}

/**
 * Run a command's follow-up effects, record the milestone actions among
 * them that failed (through the queue: a GM write), and log the failures,
 * also as notifications with `notify`. Never rejects.
 */
async function runFollowUps(
    followUp: PreparedCommand["followUp"],
    env: CommandEnv,
    notify: boolean,
): Promise<(LocalizedText | string)[]> {
    const failures = await followUp((failed) =>
        queue.run(() => recordFailedActions(failed, env), QUERY_TIMEOUT_MS),
    );
    const warnings = failures.map((failure) => failure.message);
    for (const warning of warnings)
        Logger.error(
            localize("downtime-dnd5e.Relay.FollowUpFailed", {
                error: localizeText(warning),
            }),
            notify,
        );
    return warnings;
}

/** What `promise` resolves to, or null if that takes longer than `ms` (it carries on). */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
    });
    try {
        return await Promise.race([promise, late]);
    } finally {
        clearTimeout(timer);
    }
}

export function registerQueries() {
    registerQuery(QUERY, async (data, sender, timeoutMs) => {
        if (!isActiveGM())
            throw new Error(localize("downtime-dnd5e.Relay.NotActiveGM"));
        const replyBy =
            Date.now() +
            Math.max(0, (timeoutMs ?? QUERY_TIMEOUT_MS) - REPLY_MARGIN_MS);
        return execute(data, sender, { replyBy });
    });
}

/**
 * Send a command. Runs locally on the active GM. Without a GM online, a
 * player may still use methods on an actor only they own; milestone actions
 * other than complete, lock and announce then wait for GM approval.
 * Follow-up effects that failed (a milestone macro, say), and documents a
 * failed command made but couldn't delete again, are shown to the user as
 * warnings.
 */
export async function dispatch(input: Command): Promise<CommandResult> {
    const result = await send(input);
    for (const warning of result.warnings ?? [])
        notifyWarn(
            result.ok
                ? localize("downtime-dnd5e.Relay.FollowUpFailed", {
                      error: localizeText(warning),
                  })
                : // What a failed command couldn't take back.
                  localizeText(warning),
        );
    return result;
}

async function send(input: Command): Promise<CommandResult> {
    const command: Command = {
        ...input,
        commandId: input.commandId ?? randomId(),
    };
    if (isActiveGM()) return execute(command, currentUser());

    const gm = activeGM();
    if (!gm) {
        const ownActorUse =
            command.type === "USE_METHOD" &&
            command.store.kind === "ACTOR" &&
            (await isSoleOwner(command.store.actorUuid, currentUser().id));
        if (ownActorUse)
            return execute(command, currentUser(), { withoutGM: true });
        return {
            ok: false,
            error: {
                code: "NO_GM",
                message: localize("downtime-dnd5e.V3.NoGM"),
            },
        };
    }

    try {
        return await sendQuery<CommandResult>(
            gm,
            QUERY,
            command,
            QUERY_TIMEOUT_MS,
        );
    } catch (error) {
        return {
            ok: false,
            error: {
                code: "FAILED",
                message: error instanceof Error ? error.message : String(error),
            },
        };
    }
}
