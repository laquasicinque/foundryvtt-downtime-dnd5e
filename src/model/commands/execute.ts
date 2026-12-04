/**
 * GM-side command execution. Validates every command against the
 * verified sender, applies it through a UnitOfWork, runs milestone actions,
 * and commits. Pure apart from the injected environment.
 */
import {
    effectiveDc,
    evaluateEffect,
    formulaData,
    resolveBand,
    type BandRoll,
} from "../rules/bands";
import { eligibleContributors } from "../rules/contributions";
import {
    actionResults,
    deriveState,
    effectiveEvents,
    nextSeq,
    type TrackedItemState,
} from "../rules/derive";
import { actionRecipient, detectMilestones } from "../rules/milestones";
import { parseCategory, parseTrackedItem } from "../storage/normalize/item";
import { isStorageKey } from "../storage/normalize/fields";
import { clampProgress, computeDelta } from "../rules/progress";
import { evaluateRequirements } from "../rules/requirements";
import { moveMethod } from "../authoring/editing";
import { planImport } from "../storage/exchange";
import { planTransfer } from "../storage/transfer";
import {
    canRevert,
    checkAdjustmentOn,
    hasOwnHistory,
    latestProgressEvent,
    planRevert,
    revertEventFor,
} from "../rules/revert";
import type { RevertContext } from "../../types/revert";
import { itemConfig } from "../storage/storage";
import type {
    AdjustEventData,
    ApprovalEventData,
    BandSnapshot,
    CategoryData,
    Contributor,
    Id,
    ItemLocation,
    ItemRef,
    MethodData,
    MilestoneAction,
    MilestoneActionResult,
    MilestoneData,
    MilestoneEventData,
    ProgressEventData,
    QuarantinedRecord,
    Recipient,
    ResultTable,
    RevertEventData,
    RollSummary,
    SetEventData,
    StateEventData,
    StoreRef,
    TrackedItemData,
    TrackedItemTemplate,
    UsageTier,
} from "../../types/data";
import { SCHEMA_VERSION } from "../storage/schema";
import { storeKey, WORLD_STORE } from "../storage/stores";
import { currentTier } from "../rules/usage";
import { CommandError, errorText, localized } from "./CommandError";
import type {
    ActionExecutionContext,
    ClientRoll,
    Command,
    ImportItemsCommand,
    MoveMethodCommand,
    ResolveApprovalCommand,
    TransferCommand,
    UseMethodCommand,
    CommandEnv,
    CommandResult,
    CommandUser,
} from "../../types/commands";
import type { LocalizedText } from "../../types/i18n";
import { eventBase, UnitOfWork } from "./UnitOfWork";
import { parseCommand } from "./parse";
import { isOneOf } from "../../lib/guards";
import { hashChars } from "../../lib/hash";

/** Maximum depth of ADJUST_PROGRESS chains (item A → B → C …). */
export const MAX_CHAIN_DEPTH = 5;

/** Actions that change internal state or post a message: never gated by approval. */
const UNGATED_ACTIONS = new Set<MilestoneAction["kind"]>([
    "COMPLETE",
    "LOCK",
    "ANNOUNCE",
]);

interface Run {
    env: CommandEnv;
    user: CommandUser;
    uow: UnitOfWork;
    /** The command has a `commandId`: ids of what it creates derive from it (see `derivedIds`). */
    idempotent: boolean;
    /** The prefix of those ids (null without a `commandId`). */
    idPrefix: string | null;
    /**
     * Effects that run once the changes are saved, outside the command queue:
     * milestone macros (which may send commands of their own), announcements
     * and undo macros.
     */
    followUps: FollowUp[];
    /** Document deletions (reverts). Irreversible, so they run after the follow-ups. */
    cleanups: Effect[];
    /** Documents created by this command, deleted again if none of its changes could be saved. */
    created: string[];
    /**
     * Hold every gated milestone action for GM approval (a player setting
     * their own progress through the API, which could otherwise farm rewards).
     */
    holdActions?: boolean;
}

type Effect = () => Promise<void>;

/** A follow-up effect, with the milestone action it carries out (if any). */
interface FollowUp {
    effect: Effect;
    action: ActionResultRef | null;
}

/** A milestone action's effect, before its result is saved (see `queueActionEffects`). */
interface DeferredEffect {
    actionId: Id;
    effect: Effect;
}

/** Where a milestone action's result is saved: the MILESTONE or APPROVAL event that holds it. */
export interface ActionResultRef {
    store: StoreRef;
    itemId: Id;
    eventId: Id;
    actionId: Id;
}

/** A follow-up effect that failed; `action`: the action it carried out, still saved as applied. */
export interface FollowUpFailure {
    message: LocalizedText | string;
    action: ActionResultRef | null;
}

/** What a command changed, and its follow-up effects still to run. */
export interface PreparedCommand {
    result: CommandResult;
    /**
     * Runs the follow-up effects (only after a successful command); resolves
     * to the ones that failed (see `recordFailedActions`). Call it outside the
     * command queue.
     */
    followUp: () => Promise<FollowUpFailure[]>;
}

/** Length of the prefix shared by every id a command creates. */
const ID_PREFIX_LENGTH = 10;

/**
 * The prefix of the ids a command creates: a hash of its sender and
 * `commandId`, so a sender can't pick ids that match someone else's
 * documents or events.
 */
function idPrefix(userId: string, commandId: string): string {
    return hashChars(`${userId}:${commandId}`, ID_PREFIX_LENGTH);
}

/**
 * Ids for what a command creates, derived from its sender and id: a prefix
 * plus a counter, 16 letters and digits like a Foundry id. Running the same
 * command twice creates the same ids, so both runs write the same keys (and
 * documents, which Foundry won't create twice).
 */
export function derivedIds(userId: string, commandId: string): () => string {
    return idsWithPrefix(idPrefix(userId, commandId));
}

function idsWithPrefix(prefix: string): () => string {
    let next = 0;
    return () =>
        `${prefix}${(next++).toString(36).padStart(16 - ID_PREFIX_LENGTH, "0")}`;
}

/** Items visited by the current chain, to stop ADJUST_PROGRESS loops. */
type Chain = ReadonlySet<string>;

const locKey = (loc: ItemLocation) => `${storeKey(loc.store)}/${loc.itemId}`;

/** Run a command and its follow-up effects (and record those that failed). */
export async function executeCommand(
    raw: unknown,
    user: CommandUser,
    env: CommandEnv,
): Promise<CommandResult> {
    const { result, followUp } = await prepareCommand(raw, user, env);
    const failures = await followUp();
    await recordFailedActions(failures, env);
    const warnings = failures.map((f) => f.message);
    return result.ok && warnings.length > 0 ? { ...result, warnings } : result;
}

const noFollowUp: PreparedCommand["followUp"] = async () => [];

/**
 * Validate, apply and save a command, leaving its follow-up effects to the
 * caller. The GM runs this inside the command queue and the follow-ups
 * after it, so a milestone macro that sends a command doesn't wait on the
 * command that ran it.
 */
export async function prepareCommand(
    raw: unknown,
    user: CommandUser,
    env: CommandEnv,
): Promise<PreparedCommand> {
    let run: Run | null = null;
    try {
        const command = parseCommand(raw);
        const prefix =
            command.commandId === undefined
                ? null
                : idPrefix(user.id, command.commandId);
        run = {
            env:
                prefix === null
                    ? env
                    : { ...env, randomId: idsWithPrefix(prefix) },
            user,
            uow: new UnitOfWork(env.stores),
            idempotent: prefix !== null,
            idPrefix: prefix,
            followUps: [],
            cleanups: [],
            created: [],
        };
        const earlier = await earlierDelivery(run, command);
        if (earlier) return { result: earlier, followUp: noFollowUp };
        const outcome = await dispatch(run, command);
        await run.uow.commit();
        const done = run;
        return {
            result: {
                ok: true,
                changed: run.uow.changed(),
                eventIds: outcome.eventIds,
                ...(outcome.itemId && { itemId: outcome.itemId }),
                ...(outcome.transferred && {
                    transferred: outcome.transferred,
                }),
                ...(outcome.imported !== undefined && {
                    imported: outcome.imported,
                }),
            },
            followUp: () => runFollowUps(done),
        };
    } catch (error) {
        if (run) await discardCreated(run);
        return { result: failure(error), followUp: noFollowUp };
    }
}

function failure(error: unknown): CommandResult {
    if (error instanceof CommandError) {
        return {
            ok: false,
            error: {
                code: error.code,
                message: error.text,
                ...(error.details !== undefined && {
                    details: error.details,
                }),
            },
        };
    }
    return {
        ok: false,
        error: { code: "FAILED", message: errorText(error) },
    };
}

/**
 * The same command (by `commandId`) already applied: for a command on an
 * item, the events it appended there; for an import or a copy, items with
 * its derived ids in the destination (only there when an id had to be
 * replaced: copies that keep their ids leave no trace). Nothing is applied
 * twice.
 */
async function earlierDelivery(
    run: Run,
    command: Command,
): Promise<CommandResult | null> {
    const prefix = run.idPrefix;
    if (prefix === null) return null;
    const duplicate = (eventIds: Id[]): CommandResult => ({
        ok: true,
        changed: [],
        eventIds,
        duplicate: true,
    });
    if (
        command.type === "IMPORT_ITEMS" ||
        (command.type === "TRANSFER" && command.mode === "COPY")
    ) {
        const target =
            command.type === "IMPORT_ITEMS" ? command.store : command.dest;
        const items = (await run.uow.itemsIfExists(target)) ?? [];
        return items.some((i) => i.id.startsWith(prefix))
            ? duplicate([])
            : null;
    }
    if (!("itemId" in command)) return null;
    const item = await run.uow.find({
        store: command.store,
        itemId: command.itemId,
    });
    const eventIds = (item?.history ?? [])
        .filter((e) => e.id.startsWith(prefix))
        .map((e) => e.id);
    return eventIds.length > 0 ? duplicate(eventIds) : null;
}

/** Follow-ups, then cleanups; each failure is collected, not thrown. */
async function runFollowUps(run: Run): Promise<FollowUpFailure[]> {
    const failed: FollowUpFailure[] = [];
    const effects = [
        ...run.followUps,
        ...run.cleanups.map((effect) => ({ effect, action: null })),
    ];
    for (const { effect, action } of effects) {
        try {
            await effect();
        } catch (error) {
            failed.push({ message: errorText(error), action });
        }
    }
    return failed;
}

/**
 * Record the milestone actions whose follow-up failed (a macro or an
 * announcement) as FAILED, with why. Their results were saved as applied
 * just before they ran; this completes that write, so a revert doesn't
 * undo, or refuse to undo, something that never happened. Only the GM
 * writes it (nothing to record on a player's own client); run it through
 * the command queue.
 */
export async function recordFailedActions(
    failures: readonly FollowUpFailure[],
    env: CommandEnv,
): Promise<void> {
    if (env.withoutGM) return;
    const uow = new UnitOfWork(env.stores);
    for (const { action, message } of failures) {
        if (!action) continue;
        const loc = { store: action.store, itemId: action.itemId };
        const item = await uow.find(loc);
        if (!item) continue;
        const failed = (
            result: MilestoneActionResult,
        ): MilestoneActionResult =>
            result.actionId === action.actionId && result.status === "APPLIED"
                ? { ...result, status: "FAILED", message }
                : result;
        await uow.put(loc.store, {
            ...item,
            history: item.history.map((event) => {
                if (event.id !== action.eventId) return event;
                if (event.kind === "MILESTONE")
                    return { ...event, actions: event.actions.map(failed) };
                if (event.kind === "APPROVAL")
                    return { ...event, result: failed(event.result) };
                return event;
            }),
        });
    }
    await uow.commit();
}

/** A failed command that saved nothing takes back the documents it created. */
async function discardCreated(run: Run): Promise<void> {
    if (run.created.length === 0 || run.uow.committedAny) return;
    try {
        await run.env.effects.deleteDocuments(run.created);
    } catch {
        // The command's own error is what gets reported.
    }
}

interface Outcome {
    eventIds: Id[];
    itemId?: Id;
    transferred?: Record<Id, Id>;
    imported?: number;
}

function requireGM(run: Run) {
    if (!run.user.isGM)
        throw new CommandError(
            "FORBIDDEN",
            localized("downtime-dnd5e.Error.GMOnly"),
        );
}

/** Players can't change items the GM hid or locked. */
function refuseHiddenOrLocked(item: TrackedItemData): void {
    if (item.hidden)
        throw new CommandError(
            "FORBIDDEN",
            localized("downtime-dnd5e.Error.ItemHidden"),
        );
    if (deriveState(item).locked)
        throw new CommandError(
            "LOCKED",
            localized("downtime-dnd5e.Error.ItemLocked", { item: item.name }),
        );
}

/** Identifies a set-aside record, to tell new ones from those already there. */
const quarantineKey = (record: QuarantinedRecord) =>
    `${record.path}\u0000${JSON.stringify(record.raw)}`;

async function dispatch(run: Run, command: Command): Promise<Outcome> {
    switch (command.type) {
        case "USE_METHOD":
            return useMethod(run, command);
        case "ADJUST": {
            requireGM(run);
            const loc = { store: command.store, itemId: command.itemId };
            const actorUuid = command.actorUuid ?? storeActor(command.store);
            const who = await contributor(run, actorUuid);
            const event = await recordProgress(
                run,
                loc,
                actorUuid,
                new Set([locKey(loc)]),
                (state, item) => ({
                    ...eventBase(
                        run.env.randomId(),
                        run.env.now(),
                        who,
                        command.note ?? null,
                    ),
                    kind: "ADJUST",
                    progress: computeDelta(
                        state.value,
                        command.delta,
                        item.progress,
                    ),
                }),
            );
            return { eventIds: [event.id] };
        }
        case "SET": {
            // The deprecated V1 API let owners set their own actors' progress,
            // so API sets on an owned actor store stay allowed.
            const ownApiSet =
                command.reason === "API" &&
                command.store.kind === "ACTOR" &&
                (await run.env.actors.isOwner(
                    command.store.actorUuid,
                    run.user.id,
                ));
            if (!ownApiSet) requireGM(run);
            const loc = { store: command.store, itemId: command.itemId };
            // An owner may set progress, but not on what the GM hid or locked.
            if (!run.user.isGM) {
                refuseHiddenOrLocked(await run.uow.get(loc));
                run.holdActions = true;
            }
            const actorUuid = storeActor(command.store);
            const who = await contributor(run, actorUuid);
            const event = await recordProgress(
                run,
                loc,
                actorUuid,
                new Set([locKey(loc)]),
                (state, item) => ({
                    ...eventBase(
                        run.env.randomId(),
                        run.env.now(),
                        who,
                        command.note ?? null,
                    ),
                    kind: "SET",
                    reason: command.reason ?? "MANUAL",
                    value: clampProgress(command.value, item.progress),
                    before: state.value,
                }),
            );
            return { eventIds: [event.id] };
        }
        case "REVERT_LATEST": {
            requireGM(run);
            const loc = { store: command.store, itemId: command.itemId };
            if (
                command.expectedEventId !== undefined &&
                latestProgressEvent(await run.uow.get(loc))?.id !==
                    command.expectedEventId
            )
                throw new CommandError(
                    "BLOCKED",
                    localized("downtime-dnd5e.Error.RevertTargetChanged"),
                );
            const event = await revertLatest(run, loc, 0);
            return { eventIds: [event.id] };
        }
        case "RESOLVE_APPROVAL":
            requireGM(run);
            return resolveApproval(run, command);
        case "SET_DISMISSED": {
            requireGM(run);
            const loc = { store: command.store, itemId: command.itemId };
            const item = await run.uow.get(loc);
            const ids = new Set(command.eventIds);
            await run.uow.put(loc.store, {
                ...item,
                history: item.history.map((e) =>
                    ids.has(e.id) ? { ...e, dismissed: command.dismissed } : e,
                ),
            });
            return { eventIds: [] };
        }
        case "SET_NOTE": {
            requireGM(run);
            const loc = { store: command.store, itemId: command.itemId };
            const item = await run.uow.get(loc);
            if (!item.history.some((e) => e.id === command.eventId))
                throw new CommandError(
                    "NOT_FOUND",
                    localized("downtime-dnd5e.Error.EventNotFound", {
                        id: command.eventId,
                    }),
                );
            await run.uow.put(loc.store, {
                ...item,
                history: item.history.map((e) =>
                    e.id === command.eventId ? { ...e, note: command.note } : e,
                ),
            });
            return { eventIds: [] };
        }
        case "SET_STATE": {
            requireGM(run);
            if (command.locked === undefined && command.completed === undefined)
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.NothingToChange"),
                );
            const loc = { store: command.store, itemId: command.itemId };
            const event = await run.uow.append<StateEventData>(loc, {
                ...eventBase(
                    run.env.randomId(),
                    run.env.now(),
                    await contributor(run, null),
                    command.note ?? null,
                ),
                kind: "STATE",
                ...(command.locked !== undefined && { locked: command.locked }),
                ...(command.completed !== undefined && {
                    completed: command.completed,
                }),
            });
            return { eventIds: [event.id] };
        }
        case "CREATE_ITEM":
            requireGM(run);
            return createTrackedItem(run, command.store, command.data);
        case "TRANSFER":
            requireGM(run);
            return transfer(run, command);
        case "IMPORT_ITEMS":
            requireGM(run);
            return importTrackedItems(run, command);
        case "MOVE_METHOD":
            requireGM(run);
            return moveMethodCommand(run, command);
        case "UPDATE_ITEM": {
            requireGM(run);
            const loc = { store: command.store, itemId: command.itemId };
            const item = await run.uow.get(loc);
            const merged = {
                ...itemConfig(item),
                ...command.changes,
                id: item.id,
                schemaVersion: SCHEMA_VERSION,
                history: item.history,
            };
            const parsed = parseTrackedItem(merged, {
                randomId: run.env.randomId,
                t: run.env.t,
            });
            const known = new Set(item.quarantine.map(quarantineKey));
            const newlyQuarantined = (parsed.value?.quarantine ?? []).filter(
                (record) => !known.has(quarantineKey(record)),
            );
            if (!parsed.value || newlyQuarantined.length > 0) {
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.InvalidChanges"),
                    parsed.issues.filter((i) => i.severity !== "repaired"),
                );
            }
            await run.uow.put(loc.store, parsed.value);
            // Only a change of bounds clamps (not data that was already outside them).
            const { min, max } = parsed.value.progress;
            if (min !== item.progress.min || max !== item.progress.max)
                await clampToBounds(run, loc);
            return { eventIds: [] };
        }
        case "DELETE_ITEM":
            requireGM(run);
            await run.uow.get({ store: command.store, itemId: command.itemId });
            await run.uow.remove({
                store: command.store,
                itemId: command.itemId,
            });
            return { eventIds: [] };
        case "REORDER_ITEMS": {
            requireGM(run);
            const known = new Set(
                (await run.uow.items(command.store)).map((i) => i.id),
            );
            await run.uow.setOrder(
                command.store,
                command.order.filter((id) => known.has(id)),
            );
            return { eventIds: [] };
        }
        case "SET_CATEGORIES": {
            requireGM(run);
            const categories: CategoryData[] = [];
            for (const raw of command.categories) {
                const parsed = parseCategory(raw, {
                    randomId: run.env.randomId,
                    t: run.env.t,
                });
                if (!parsed.value)
                    throw new CommandError(
                        "INVALID",
                        localized("downtime-dnd5e.Error.InvalidCategory"),
                        parsed.issues,
                    );
                categories.push(parsed.value);
            }
            await run.uow.setCategories(command.store, categories);
            return { eventIds: [] };
        }
    }
}

// ── Contributors ─────────────────────────────────────────────────────────────

async function contributor(
    run: Run,
    actorUuid: string | null,
): Promise<Contributor> {
    return {
        actorUuid,
        actorName: actorUuid ? await run.env.actors.name(actorUuid) : null,
        userId: run.user.id,
        userName: run.user.name,
        userWasGM: run.user.isGM,
    };
}

/** An actor store's actor: who a change made without an actor counts as, as for method use. */
function storeActor(store: StoreRef): string | null {
    return store.kind === "ACTOR" ? store.actorUuid : null;
}

async function existingActors(run: Run, uuids: string[]): Promise<string[]> {
    const exists = await Promise.all(
        uuids.map((uuid) => run.env.actors.exists(uuid)),
    );
    return uuids.filter((_, i) => exists[i]);
}

// ── Method use ───────────────────────────────────────────────────────────────

async function useMethod(
    run: Run,
    command: UseMethodCommand,
): Promise<Outcome> {
    const { env, user, uow } = run;
    const loc = { store: command.store, itemId: command.itemId };
    const actorUuid =
        command.store.kind === "ACTOR"
            ? command.store.actorUuid
            : command.actorUuid;

    if (actorUuid && !(await env.actors.exists(actorUuid)))
        throw new CommandError(
            "NOT_FOUND",
            localized("downtime-dnd5e.Error.ActorNotFound"),
        );
    if (!user.isGM) {
        if (
            command.store.kind === "ACTOR" &&
            !(await env.actors.isOwner(command.store.actorUuid, user.id))
        )
            throw new CommandError(
                "FORBIDDEN",
                localized("downtime-dnd5e.Error.NotOwner"),
            );
        if (
            command.store.kind === "WORLD" &&
            actorUuid &&
            !(await env.actors.isOwner(actorUuid, user.id))
        )
            throw new CommandError(
                "FORBIDDEN",
                localized("downtime-dnd5e.Error.NotActingOwner"),
            );
    }

    const item = await uow.get(loc);
    if (item.hidden && !user.isGM)
        throw new CommandError(
            "FORBIDDEN",
            localized("downtime-dnd5e.Error.ItemHidden"),
        );
    const state = deriveState(item);
    if (state.locked)
        throw new CommandError(
            "LOCKED",
            localized("downtime-dnd5e.Error.ItemLocked", { item: item.name }),
        );

    const method = item.methods.find((m) => m.id === command.methodId);
    if (!method)
        throw new CommandError(
            "NOT_FOUND",
            localized("downtime-dnd5e.Error.MethodNotFound", {
                id: command.methodId,
            }),
        );
    if (method.hidden && !user.isGM)
        throw new CommandError(
            "FORBIDDEN",
            localized("downtime-dnd5e.Error.MethodHidden"),
        );
    if (method.kind === "MANUAL" && method.gmOnly && !user.isGM)
        throw new CommandError(
            "FORBIDDEN",
            localized("downtime-dnd5e.Error.GMOnlyMethod"),
        );

    // Requirements (the item's and the method's): GMs may bypass (they always have the final say).
    const requirements = [...item.requirements, ...method.requirements];
    const availability = evaluateRequirements(
        { requirements },
        {
            actor: actorUuid ? await env.actors.view(actorUuid) : null,
            refs: {
                self: item,
                sameStore: await uow.items(loc.store),
                worldStore:
                    loc.store.kind === "WORLD"
                        ? null
                        : await uow.itemsIfExists(WORLD_STORE),
                actingActorStore:
                    actorUuid &&
                    !(
                        loc.store.kind === "ACTOR" &&
                        loc.store.actorUuid === actorUuid
                    )
                        ? await uow.itemsIfExists({ kind: "ACTOR", actorUuid })
                        : null,
            },
            macroResults: new Map(
                Object.entries(command.macroRequirements ?? {}),
            ),
        },
    );
    if (availability.state !== "AVAILABLE" && !user.isGM)
        throw new CommandError(
            "UNAVAILABLE",
            localized("downtime-dnd5e.Error.RequirementsUnmet"),
            availability,
        );

    const who = await contributor(run, actorUuid);
    const usage = currentTier(item, method.id, who);
    if (usage && isOneOf(usage.tier, "kind", ["DISABLE", "HIDE"]) && !user.isGM)
        throw new CommandError(
            "UNAVAILABLE",
            usage.tier.kind === "DISABLE" && usage.tier.hint
                ? usage.tier.hint
                : localized("downtime-dnd5e.Error.UsageLimit"),
        );

    const rollData = actorUuid ? await env.actors.rollData(actorUuid) : {};
    const resolved = await resolveMethodEffect(
        run,
        method,
        command,
        usage?.tier ?? null,
        rollData,
    );

    const event = await recordProgress(
        run,
        loc,
        actorUuid,
        new Set([locKey(loc)]),
        (current, currentItem) => ({
            ...eventBase(env.randomId(), env.now(), who),
            kind: "METHOD",
            methodId: method.id,
            method: { name: method.name, kind: method.kind },
            band: resolved.band,
            roll: resolved.roll,
            usageTier: usage?.index ?? null,
            progress: computeDelta(
                current.value,
                resolved.requested,
                currentItem.progress,
            ),
        }),
    );
    return { eventIds: [event.id] };
}

interface ResolvedEffect {
    requested: number;
    band: BandSnapshot | null;
    roll: RollSummary | null;
}

async function resolveMethodEffect(
    run: Run,
    method: MethodData,
    command: UseMethodCommand,
    tier: UsageTier | null,
    rollData: Record<string, unknown>,
): Promise<ResolvedEffect> {
    const evaluate = run.env.evaluateFormula;
    switch (method.kind) {
        case "ABILITY":
        case "SKILL":
        case "TOOL": {
            if (!command.roll)
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.RollRequired"),
                );
            const table =
                tier?.kind === "RESULTS" ? tier.results : method.results;
            return resolveRoll(
                table,
                method.dc,
                command.roll,
                rollData,
                evaluate,
            );
        }
        case "FIXED": {
            const effect =
                tier?.kind === "EFFECT" ? tier.effect : method.effect;
            return {
                requested: await evaluateEffect(
                    effect,
                    formulaData(null, rollData),
                    evaluate,
                ),
                band: {
                    id: `${method.id}:fixed`,
                    label: method.name,
                    countsAs: method.countsAs,
                },
                roll: null,
            };
        }
        case "MANUAL": {
            if (
                typeof command.amount !== "number" ||
                !Number.isFinite(command.amount)
            )
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.AmountRequired"),
                );
            return { requested: command.amount, band: null, roll: null };
        }
        case "MACRO": {
            const result = command.macroResult;
            if (!result)
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.MacroNoResult"),
                );
            if ("delta" in result) {
                if (!Number.isFinite(result.delta))
                    throw new CommandError(
                        "INVALID",
                        localized("downtime-dnd5e.Error.MacroDeltaNotNumber"),
                    );
                return { requested: result.delta, band: null, roll: null };
            }
            const table =
                tier?.kind === "RESULTS" ? tier.results : method.results;
            if (!table)
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.MacroNoTable"),
                );
            return resolveRoll(table, null, result.roll, rollData, evaluate);
        }
    }
}

async function resolveRoll(
    table: ResultTable,
    methodDc: number | null,
    roll: ClientRoll,
    rollData: Record<string, unknown>,
    evaluate: CommandEnv["evaluateFormula"],
): Promise<ResolvedEffect> {
    if (!Number.isFinite(roll.total))
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.RollTotalNotNumber"),
        );
    const dc = effectiveDc(methodDc, roll.activityDc);
    const bandRoll: BandRoll = {
        total: roll.total,
        natural: roll.natural,
        dc: dc.dc,
    };
    const band = resolveBand(table, bandRoll);
    if (!band)
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Error.NoBandMatched"),
        );
    return {
        requested: await evaluateEffect(
            band.effect,
            formulaData(bandRoll, rollData),
            evaluate,
        ),
        band: { id: band.id, label: band.label, countsAs: band.countsAs },
        roll: {
            formula: roll.formula,
            total: roll.total,
            natural: roll.natural,
            dc: dc.dc,
            dcSource: dc.source,
            rolled: roll.rolled,
            rollMode: roll.rollMode,
            messageId: roll.messageId,
        },
    };
}

// ── Progress + milestones ────────────────────────────────────────────────────

function progressChange(event: ProgressEventData): {
    before: number;
    after: number;
} {
    if (event.kind === "SET")
        return { before: event.before, after: event.value };
    return { before: event.progress.before, after: event.progress.after };
}

/** Append a progress event, then fire any milestones it hits. */
async function recordProgress<E extends ProgressEventData>(
    run: Run,
    loc: ItemLocation,
    actorUuid: string | null,
    chain: Chain,
    build: (state: TrackedItemState, item: TrackedItemData) => Omit<E, "seq">,
): Promise<E> {
    const item = await run.uow.get(loc);
    const state = deriveState(item);
    const event = await run.uow.append<E>(loc, build(state, item));
    const { before, after } = progressChange(event);

    const updated = await run.uow.get(loc);
    for (const milestone of detectMilestones(
        updated.milestones,
        before,
        after,
        state.milestoneFires,
        state.peak,
    )) {
        await fireMilestone(run, loc, milestone, event, actorUuid, chain);
    }
    return event;
}

/**
 * After the bounds change, record the clamp as a SET so the fold, later
 * deltas (computed from the clamped value) and milestones agree. `before` is
 * the value shown before, so the SET doesn't count as lowering progress.
 */
async function clampToBounds(run: Run, loc: ItemLocation): Promise<void> {
    const state = deriveState(await run.uow.get(loc));
    if (state.rawValue === state.value) return;
    await run.uow.append<SetEventData>(loc, {
        ...eventBase(
            run.env.randomId(),
            run.env.now(),
            await contributor(run, null),
        ),
        kind: "SET",
        reason: "MANUAL",
        value: state.value,
        before: state.value,
    });
}

function blankResult(
    action: MilestoneAction,
    status: MilestoneActionResult["status"],
    message: MilestoneActionResult["message"] = null,
): MilestoneActionResult {
    return {
        actionId: action.id,
        kind: action.kind,
        status,
        message,
        createdUuids: [],
        createdItems: [],
        adjustedEvent: null,
        recipientUuids: [],
        // Kept so the action can be undone after it's edited or removed.
        ...(action.kind === "MACRO" &&
            action.undoMacroUuid && { undoMacroUuid: action.undoMacroUuid }),
    };
}

function needsApproval(
    run: Run,
    item: TrackedItemData,
    action: MilestoneAction,
): boolean {
    if (UNGATED_ACTIONS.has(action.kind)) return false;
    // Grants, effects, macros and writes to other items need the GM's permissions.
    if (run.env.withoutGM || run.holdActions) return true;
    const recipient = actionRecipient(action);
    if (
        recipient &&
        "selection" in recipient &&
        recipient.selection === "GM_PICKS"
    )
        return true;
    const policy =
        item.approval === "WORLD_DEFAULT"
            ? run.env.approvalDefault()
            : item.approval;
    // A GM triggering the milestone is the approval.
    return policy === "GM" && !run.user.isGM;
}

async function fireMilestone(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    cause: ProgressEventData,
    actorUuid: string | null,
    chain: Chain,
): Promise<MilestoneEventData> {
    const item = await run.uow.get(loc);
    const results: MilestoneActionResult[] = [];
    const deferred: DeferredEffect[] = [];
    for (const action of milestone.actions) {
        if (needsApproval(run, item, action)) {
            results.push(blankResult(action, "PENDING_APPROVAL"));
            continue;
        }
        results.push(
            await executeAction(
                run,
                loc,
                milestone,
                action,
                actorUuid,
                chain,
                null,
                cause.seq,
                deferred,
            ),
        );
    }
    const event = await run.uow.append<MilestoneEventData>(loc, {
        ...eventBase(
            run.env.randomId(),
            run.env.now(),
            await contributor(run, actorUuid),
        ),
        kind: "MILESTONE",
        milestoneId: milestone.id,
        causeEventId: cause.id,
        actions: results,
        milestone: {
            label: milestone.label,
            at: milestone.at,
            revertWithCause: milestone.revertWithCause,
        },
    });
    queueActionEffects(run, loc, event.id, deferred);
    return event;
}

/** Queue actions' effects as follow-ups, with the event that holds their results. */
function queueActionEffects(
    run: Run,
    loc: ItemLocation,
    eventId: Id,
    deferred: readonly DeferredEffect[],
): void {
    for (const { actionId, effect } of deferred)
        run.followUps.push({
            effect,
            action: { store: loc.store, itemId: loc.itemId, eventId, actionId },
        });
}

/**
 * Resolve recipient actor uuids. Throws CommandError("FAILED") with a reason
 * when there are none. Contributors are counted as of the firing: up to and
 * including the cause event (`causeSeq`), so approving later, or a second
 * EVERY firing from the same change, sees the same contributors.
 */
async function resolveRecipients(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    recipient: Recipient,
    actorUuid: string | null,
    causeSeq: number | null,
): Promise<string[]> {
    let uuids: string[];
    switch (recipient.type) {
        case "TRIGGERING_ACTOR":
            if (!actorUuid)
                throw new CommandError(
                    "FAILED",
                    localized("downtime-dnd5e.Error.NoTriggeringActor"),
                );
            uuids = [actorUuid];
            break;
        case "OWNING_ACTOR":
            if (loc.store.kind !== "ACTOR")
                throw new CommandError(
                    "FAILED",
                    localized("downtime-dnd5e.Error.WorldNoOwner"),
                );
            uuids = [loc.store.actorUuid];
            break;
        case "ACTOR":
            uuids = recipient.actorUuids;
            break;
        case "CONTRIBUTORS": {
            const item = await run.uow.get(loc);
            uuids = eligibleContributors(
                item,
                milestone.id,
                recipient.filter,
                causeSeq === null ? undefined : causeSeq + 1,
            )
                .map((c) => c.contributor.actorUuid)
                .filter((uuid): uuid is string => uuid !== null);
            break;
        }
    }
    const existing = await existingActors(run, [...new Set(uuids)]);
    if (existing.length === 0)
        throw new CommandError(
            "FAILED",
            localized("downtime-dnd5e.Error.NoRecipients"),
        );
    return existing;
}

async function executeAction(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    action: MilestoneAction,
    actorUuid: string | null,
    chain: Chain,
    pickedRecipients: string[] | null,
    /** seq of the progress event that fired the milestone, null if unknown. */
    causeSeq: number | null,
    /** Collects effects that run after the save (see `queueActionEffects`). */
    deferred: DeferredEffect[],
): Promise<MilestoneActionResult> {
    const result = blankResult(action, "APPLIED");
    const item = await run.uow.get(loc);
    const defer = (effect: Effect) =>
        deferred.push({ actionId: action.id, effect });
    const ctx: ActionExecutionContext = {
        store: loc.store,
        item,
        milestoneId: milestone.id,
        action,
        triggeringActorUuid: actorUuid,
    };
    const recipients = async (recipient: Recipient) =>
        pickedRecipients ??
        resolveRecipients(run, loc, milestone, recipient, actorUuid, causeSeq);

    try {
        switch (action.kind) {
            case "COMPLETE":
            case "LOCK":
                break;
            case "ANNOUNCE": {
                // Posted once the milestone is saved (see Run.followUps).
                const messageId = run.idempotent
                    ? run.env.randomId()
                    : undefined;
                defer(() =>
                    run.env.effects.announce(
                        action.message,
                        action.audience,
                        ctx,
                        messageId,
                    ),
                );
                break;
            }
            case "GRANT_ITEM":
            case "APPLY_EFFECT": {
                result.recipientUuids = await recipients(action.recipient);
                for (const uuid of result.recipientUuids) {
                    const documentId = run.idempotent
                        ? run.env.randomId()
                        : undefined;
                    const created =
                        action.kind === "GRANT_ITEM"
                            ? await run.env.effects.grantItem(
                                  action.sourceUuid,
                                  action.quantity,
                                  uuid,
                                  documentId,
                              )
                            : await run.env.effects.applyEffect(
                                  action.sourceUuid,
                                  uuid,
                                  documentId,
                              );
                    result.createdUuids.push(...created);
                    run.created.push(...created);
                }
                break;
            }
            case "ADD_TRACKED_ITEM": {
                let stores: StoreRef[];
                if (action.store === "SAME") stores = [loc.store];
                else if (action.store === "WORLD") stores = [WORLD_STORE];
                else {
                    if (!action.recipient)
                        throw new CommandError(
                            "FAILED",
                            localized(
                                "downtime-dnd5e.Error.NoRecipientForItem",
                            ),
                        );
                    result.recipientUuids = await recipients(action.recipient);
                    stores = result.recipientUuids.map((uuid) => ({
                        kind: "ACTOR",
                        actorUuid: uuid,
                    }));
                }
                for (const store of stores) {
                    const created = instantiateTemplate(
                        action.template,
                        run.env.randomId(),
                    );
                    // Never replace an item (ids derived from a command id could repeat one).
                    if (await run.uow.find({ store, itemId: created.id }))
                        throw new CommandError(
                            "FAILED",
                            localized("downtime-dnd5e.Error.ItemIdTaken", {
                                id: created.id,
                            }),
                        );
                    await run.uow.put(store, created);
                    result.createdItems.push({ store, itemId: created.id });
                }
                break;
            }
            case "ADJUST_PROGRESS": {
                const target = await locateRef(run, loc, action.ref, actorUuid);
                if (!target)
                    throw new CommandError(
                        "FAILED",
                        localized("downtime-dnd5e.Error.AdjustTargetNotFound"),
                    );
                if (chain.has(locKey(target)))
                    throw new CommandError(
                        "FAILED",
                        localized("downtime-dnd5e.Error.AdjustLoop"),
                    );
                if (chain.size >= MAX_CHAIN_DEPTH)
                    throw new CommandError(
                        "FAILED",
                        localized("downtime-dnd5e.Error.AdjustChainTooDeep", {
                            max: MAX_CHAIN_DEPTH,
                        }),
                    );
                const who = await contributor(run, actorUuid);
                const event = await recordProgress<AdjustEventData>(
                    run,
                    target,
                    actorUuid,
                    new Set([...chain, locKey(target)]),
                    (state, targetItem) => ({
                        ...eventBase(run.env.randomId(), run.env.now(), who),
                        kind: "ADJUST",
                        progress: computeDelta(
                            state.value,
                            action.delta,
                            targetItem.progress,
                        ),
                    }),
                );
                result.adjustedEvent = { ...target, eventId: event.id };
                break;
            }
            case "MACRO":
                // Runs once the milestone is saved, outside the command queue,
                // so the macro can use the module API (see Run.followUps).
                // Saved as applied; `recordFailedActions` corrects that if it throws.
                defer(() =>
                    run.env.effects.runMacro(action.macroUuid, {
                        ...ctx,
                        undo: false,
                    }),
                );
                break;
        }
    } catch (error) {
        return {
            ...result,
            status: "FAILED",
            message: errorText(error),
        };
    }
    return result;
}

/** Same resolution order as requirements: same store → world → acting actor's store. */
async function locateRef(
    run: Run,
    loc: ItemLocation,
    ref: ItemRef,
    actorUuid: string | null,
): Promise<ItemLocation | null> {
    if (ref.kind === "SELF") return loc;
    const candidates: StoreRef[] = [loc.store];
    if (loc.store.kind !== "WORLD") candidates.push(WORLD_STORE);
    if (
        actorUuid &&
        !(loc.store.kind === "ACTOR" && loc.store.actorUuid === actorUuid)
    )
        candidates.push({ kind: "ACTOR", actorUuid });
    for (const store of candidates) {
        const items = await run.uow.itemsIfExists(store);
        if (items?.some((i) => i.id === ref.id))
            return { store, itemId: ref.id };
    }
    return null;
}

export function instantiateTemplate(
    template: TrackedItemTemplate,
    id: Id,
): TrackedItemData {
    return {
        ...structuredClone(template),
        schemaVersion: SCHEMA_VERSION,
        id,
        history: [],
        quarantine: [],
    };
}

// ── Approvals ────────────────────────────────────────────────────────────────

async function resolveApproval(
    run: Run,
    command: ResolveApprovalCommand,
): Promise<Outcome> {
    const loc = { store: command.store, itemId: command.itemId };
    const item = await run.uow.get(loc);
    const events = effectiveEvents(item.history);
    const milestoneEvent = events.find(
        (e): e is MilestoneEventData =>
            e.kind === "MILESTONE" && e.id === command.milestoneEventId,
    );
    if (!milestoneEvent)
        throw new CommandError(
            "NOT_FOUND",
            localized("downtime-dnd5e.Error.MilestoneEventNotFound"),
        );
    const current = actionResults(events).get(
        `${milestoneEvent.id}:${command.actionId}`,
    );
    if (current?.status !== "PENDING_APPROVAL")
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.NotAwaitingApproval"),
        );

    const milestone = item.milestones.find(
        (m) => m.id === milestoneEvent.milestoneId,
    );
    const action = milestone?.actions.find((a) => a.id === command.actionId);
    const cause = item.history.find(
        (e) => e.id === milestoneEvent.causeEventId,
    );
    const actorUuid = cause?.contributor.actorUuid ?? storeActor(loc.store);

    let result: MilestoneActionResult;
    const deferred: DeferredEffect[] = [];
    if (!command.approved) {
        result = { ...current, status: "REJECTED" };
    } else if (!milestone || !action) {
        result = {
            ...current,
            status: "FAILED",
            message: localized("downtime-dnd5e.Error.MilestoneOrActionGone"),
        };
    } else {
        const recipient = actionRecipient(action);
        let picked: string[] | null = null;
        if (
            recipient &&
            "selection" in recipient &&
            recipient.selection === "GM_PICKS"
        ) {
            picked = await existingActors(run, command.recipientUuids ?? []);
            if (recipient.type === "ACTOR")
                picked = picked.filter((uuid) =>
                    recipient.actorUuids.includes(uuid),
                );
            if (picked.length === 0)
                throw new CommandError(
                    "INVALID",
                    localized("downtime-dnd5e.Error.PickRecipient"),
                );
        }
        result = await executeAction(
            run,
            loc,
            milestone,
            action,
            actorUuid,
            new Set([locKey(loc)]),
            picked,
            // As of the firing, not of the approval.
            cause?.seq ?? milestoneEvent.seq - 1,
            deferred,
        );
    }

    const event = await run.uow.append<ApprovalEventData>(loc, {
        ...eventBase(
            run.env.randomId(),
            run.env.now(),
            await contributor(run, null),
        ),
        kind: "APPROVAL",
        milestoneEventId: milestoneEvent.id,
        actionId: command.actionId,
        approved: command.approved,
        result,
    });
    queueActionEffects(run, loc, event.id, deferred);
    return { eventIds: [event.id] };
}

// ── Reverts ──────────────────────────────────────────────────────────────────

function revertContext(run: Run): RevertContext {
    const ctx: RevertContext = {
        trackedItemHasHistory: async (location) =>
            hasOwnHistory(await run.uow.find(location)),
        checkAdjustment: async (target, eventId) =>
            checkAdjustmentOn(await run.uow.find(target), eventId, ctx),
    };
    return ctx;
}

async function revertLatest(
    run: Run,
    loc: ItemLocation,
    depth: number,
): Promise<RevertEventData> {
    if (depth > MAX_CHAIN_DEPTH)
        throw new CommandError(
            "BLOCKED",
            localized("downtime-dnd5e.Error.RevertChainTooDeep"),
        );
    const item = await run.uow.get(loc);
    const plan = await planRevert(item, revertContext(run));
    if (!plan)
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.NothingToRevert"),
        );
    if (!canRevert(plan))
        throw new CommandError(
            "BLOCKED",
            localized("downtime-dnd5e.Error.CannotRevert"),
            plan.blockers,
        );

    for (const step of plan.undo) {
        switch (step.kind) {
            case "DERIVED":
            case "NONE":
                break;
            case "DELETE_DOCUMENTS": {
                // Irreversible: only once the revert is saved, after the undo macros.
                const { uuids } = step;
                if (uuids.length > 0)
                    run.cleanups.push(() =>
                        run.env.effects.deleteDocuments(uuids),
                    );
                break;
            }
            case "DELETE_TRACKED_ITEMS":
                for (const created of step.items) {
                    if (await run.uow.find(created))
                        await run.uow.remove(created);
                }
                break;
            case "REVERT_ADJUSTMENT": {
                const target = await run.uow.find(step.target);
                if (
                    target &&
                    latestProgressEvent(target)?.id === step.eventId
                ) {
                    await revertLatest(run, step.target, depth + 1);
                }
                break;
            }
            case "RUN_UNDO_MACRO": {
                // Planned from this event, so it's in the history.
                const milestoneEvent = item.history.find(
                    (e): e is MilestoneEventData =>
                        e.kind === "MILESTONE" &&
                        e.id === step.milestoneEventId,
                );
                if (!milestoneEvent) break;
                // The action may have been edited or removed since it ran;
                // its undo macro (from when it ran) still runs, without it.
                const action = item.milestones
                    .find((m) => m.id === milestoneEvent.milestoneId)
                    ?.actions.find((a) => a.id === step.actionId);
                // Runs once the revert is saved, outside the command queue (see Run.followUps).
                const macroUuid = step.macroUuid;
                const undoCtx = {
                    store: loc.store,
                    item,
                    milestoneId: milestoneEvent.milestoneId,
                    action: action?.kind === "MACRO" ? action : null,
                    triggeringActorUuid: plan.target.contributor.actorUuid,
                    undo: true,
                };
                run.followUps.push({
                    effect: () => run.env.effects.runMacro(macroUuid, undoCtx),
                    action: null,
                });
                break;
            }
        }
    }

    // `append` assigns the real seq; revertEventFor needs a full base.
    const current = await run.uow.get(loc);
    return run.uow.append<RevertEventData>(
        loc,
        revertEventFor(plan, {
            id: run.env.randomId(),
            seq: nextSeq(current),
            timestamp: run.env.now(),
            contributor: await contributor(run, null),
        }),
    );
}

// ── Items ────────────────────────────────────────────────────────────────────

async function createTrackedItem(
    run: Run,
    store: StoreRef,
    data: unknown,
): Promise<Outcome> {
    const existing = new Set((await run.uow.items(store)).map((i) => i.id));
    const raw =
        typeof data === "object" && data !== null
            ? (data as Record<string, unknown>)
            : {};
    // Ids become update paths (`items.<id>`), so only safe ones are kept.
    const wanted =
        typeof raw.id === "string" && isStorageKey(raw.id) ? raw.id : null;
    // The same command delivered again: it created that item. (The API
    // leaves a taken id out, for a copy with a new one.)
    if (wanted !== null && existing.has(wanted) && run.idempotent)
        return { eventIds: [], itemId: wanted };
    const requested = wanted !== null && !existing.has(wanted) ? wanted : null;
    let generated = requested === null ? run.env.randomId() : null;
    if (generated !== null && existing.has(generated)) {
        // The same command delivered again (ids derive from its id): already created.
        if (run.idempotent) return { eventIds: [], itemId: generated };
        while (existing.has(generated)) generated = run.env.randomId();
    }
    const requestedId = requested ?? generated!;
    const parsed = parseTrackedItem(
        { history: [], ...raw, schemaVersion: SCHEMA_VERSION, id: requestedId },
        { randomId: run.env.randomId, t: run.env.t },
    );
    if (!parsed.value)
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.InvalidItem"),
            parsed.issues,
        );
    if (parsed.value.quarantine.length > 0)
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.ItemInvalidParts"),
            parsed.issues.filter((i) => i.severity !== "repaired"),
        );
    if (parsed.value.history.some((event) => !isStorageKey(event.id)))
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.InvalidItem"),
        );
    await run.uow.put(store, parsed.value);
    return { eventIds: [], itemId: parsed.value.id };
}

// ── Transfers ────────────────────────────────────────────────────────────────

async function transfer(run: Run, command: TransferCommand): Promise<Outcome> {
    const { store: source, dest, mode } = command;
    if (storeKey(source) === storeKey(dest) && mode === "MOVE")
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.SameDestination"),
        );
    if (command.itemIds.length === 0)
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.NothingToTransfer"),
        );
    const sourceItems = await run.uow.items(source);
    for (const id of command.itemIds)
        if (!sourceItems.some((i) => i.id === id))
            throw new CommandError(
                "NOT_FOUND",
                localized("downtime-dnd5e.Error.ItemNotFound", { id }),
            );
    const worldItems =
        source.kind === "WORLD" || dest.kind === "WORLD"
            ? null
            : await run.uow.itemsIfExists(WORLD_STORE);

    const plan = planTransfer(
        {
            mode,
            source,
            dest,
            sourceItems,
            sourceCategories: await run.uow.categories(source),
            destItems: await run.uow.items(dest),
            destCategories: await run.uow.categories(dest),
            worldItems,
            itemIds: command.itemIds,
        },
        command.choices,
        run.env.randomId,
    );

    // Everything written must parse cleanly, as on create.
    for (const item of [...plan.result.create, ...plan.result.updateSource]) {
        const parsed = parseTrackedItem(structuredClone(item), {
            randomId: run.env.randomId,
            t: run.env.t,
        });
        if (
            !parsed.value ||
            parsed.value.quarantine.length > item.quarantine.length
        )
            throw new CommandError(
                "INVALID",
                localized("downtime-dnd5e.Error.WouldBeInvalid", {
                    item: item.name,
                }),
                parsed.issues.filter((i) => i.severity !== "repaired"),
            );
    }

    if (plan.result.destCategories)
        await run.uow.setCategories(dest, plan.result.destCategories);
    for (const item of plan.result.create) await run.uow.put(dest, item);
    for (const item of plan.result.updateSource)
        await run.uow.put(source, item);
    for (const itemId of plan.result.remove)
        await run.uow.remove({ store: source, itemId });

    return {
        eventIds: [],
        transferred: Object.fromEntries(
            plan.entries.map((e) => [e.sourceId, e.destId]),
        ),
    };
}

// ── Imports ──────────────────────────────────────────────────────────────────

async function importTrackedItems(
    run: Run,
    command: ImportItemsCommand,
): Promise<Outcome> {
    const randomId = run.env.randomId;
    const items = command.items
        .map((raw) => parseTrackedItem(raw, { randomId, t: run.env.t }).value)
        .filter((item): item is TrackedItemData => item !== null);
    const categories = command.categories
        .map((raw) => parseCategory(raw, { randomId, t: run.env.t }).value)
        .filter((c): c is CategoryData => c !== null);
    if (items.length === 0 && categories.length === 0)
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.NothingToImport"),
        );
    const plan = planImport(
        { items, categories },
        await run.uow.items(command.store),
        await run.uow.categories(command.store),
        randomId,
    );
    if (plan.destCategories)
        await run.uow.setCategories(command.store, plan.destCategories);
    for (const item of plan.create) await run.uow.put(command.store, item);
    return {
        eventIds: [],
        imported: plan.create.length,
        transferred: plan.renamed,
    };
}

// ── Moving methods ───────────────────────────────────────────────────────────

async function moveMethodCommand(
    run: Run,
    command: MoveMethodCommand,
): Promise<Outcome> {
    const from = { store: command.store, itemId: command.itemId };
    const to = { store: command.dest, itemId: command.destItemId };
    const source = await run.uow.get(from);
    const target = locKey(from) === locKey(to) ? source : await run.uow.get(to);
    if (!source.methods.some((m) => m.id === command.methodId))
        throw new CommandError(
            "NOT_FOUND",
            localized("downtime-dnd5e.Error.MethodGone"),
        );
    const moved = moveMethod(
        source,
        target,
        command.methodId,
        command.index,
        command.copy,
        run.env.randomId,
    );
    for (const item of [moved.source, moved.target]) {
        const parsed = parseTrackedItem(structuredClone(item), {
            randomId: run.env.randomId,
            t: run.env.t,
        });
        if (
            !parsed.value ||
            parsed.value.quarantine.length > item.quarantine.length
        )
            throw new CommandError(
                "INVALID",
                localized("downtime-dnd5e.Error.WouldBeInvalid", {
                    item: item.name,
                }),
            );
    }
    // A moved method leaves its source store: write that store last.
    if (!command.copy && storeKey(from.store) !== storeKey(to.store))
        run.uow.commitLast(from.store);
    await run.uow.put(from.store, moved.source);
    if (locKey(from) !== locKey(to)) await run.uow.put(to.store, moved.target);
    return { eventIds: [] };
}
