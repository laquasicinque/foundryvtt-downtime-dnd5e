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
    revertedEventIds,
    type TrackedItemState,
} from "../rules/derive";
import {
    actionRecipient,
    catchUpOnEdit,
    detectFirings,
} from "../rules/milestones";
import { parseCategory, parseTrackedItem } from "../storage/normalize/item";
import { isStorageKey } from "../storage/normalize/fields";
import { clampProgress, computeDelta } from "../rules/progress";
import { isEditSet } from "../rules/events";
import { evaluateRequirements } from "../rules/requirements";
import { moveMethod } from "../authoring/editing";
import { planImport } from "../storage/exchange";
import {
    planTransfer,
    relocateHistory,
    storesNamedBy,
    type TransferPlan,
} from "../storage/transfer";
import {
    canRevert,
    checkAdjustmentOn,
    hasOwnHistory,
    latestProgressEvent,
    moveFiringsToEdits,
    planRevert,
    revertEventFor,
} from "../rules/revert";
import type { MilestoneActionStep, RevertContext } from "../../types/revert";
import { withNewIds } from "../storage/compendium";
import { itemConfig } from "../storage/storage";
import type {
    ActionCause,
    AdjustEventData,
    ApprovalEventData,
    BandSnapshot,
    CategoryData,
    Contributor,
    HeldAction,
    HistoryEventData,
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
    AddFromCompendiumCommand,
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
    /**
     * Document writes once the changes are saved: deletions (reverts) and
     * re-marks (moves). Irreversible, so they run after the follow-ups.
     */
    cleanups: Cleanup[];
    /** Documents created by this command, deleted again if the event recording them isn't saved. */
    created: { uuid: string; savedWith: EventRef }[];
    /** What a saved change didn't do (reported with the follow-ups' failures). */
    notices: { message: LocalizedText | string; savedWith: EventRef }[];
    /**
     * Hold every gated milestone action for GM approval (a player setting
     * their own progress through the API, which could otherwise farm rewards).
     */
    holdActions?: boolean;
}

type Effect = () => Promise<void>;

/** A history event, by where it is. */
export interface EventRef extends ItemLocation {
    eventId: Id;
}

/**
 * A follow-up effect, with the milestone action it carries out (if any) and
 * the event that records it: it runs only if that event is saved.
 */
interface FollowUp {
    effect: Effect;
    action: ActionResultRef | null;
    savedWith: EventRef;
}

/** A document write (see `Run.cleanups`), run only if the event it goes by is saved. */
interface Cleanup {
    effect: Effect;
    savedWith: EventRef;
}

/** A milestone action's effect, before its result is saved (see `queueActionEffects`). */
interface DeferredEffect {
    actionId: Id;
    effect: Effect;
}

/** Where a milestone action's result is saved: the MILESTONE or APPROVAL event that holds it. */
export interface ActionResultRef extends EventRef {
    actionId: Id;
}

/** A follow-up effect that failed; `action`: the action it carried out, still saved as applied. */
export interface FollowUpFailure {
    message: LocalizedText | string;
    action: ActionResultRef | null;
}

/** Saves which milestone actions' follow-ups failed (see `recordFailedActions`). */
export type RecordFailures = (failures: FollowUpFailure[]) => Promise<void>;

/** What a command changed, and its follow-up effects still to run. */
export interface PreparedCommand {
    result: CommandResult;
    /**
     * Runs the follow-up effects (only after a successful command), then
     * `record`s the milestone actions among them that failed (by default
     * `recordFailedActions`, run directly; the GM runs it through the
     * command queue) before their items may be reverted again. Resolves to
     * the failures (a failed `record` too). Call it outside the command
     * queue.
     */
    followUp: (record?: RecordFailures) => Promise<FollowUpFailure[]>;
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
    let committing = false;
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
            notices: [],
        };
        const earlier = await earlierDelivery(run, command);
        if (earlier) return { result: earlier, followUp: noFollowUp };
        const outcome = await dispatch(run, command);
        committing = true;
        await run.uow.commit();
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
            followUp: followUpOf(run, () => true),
        };
    } catch (error) {
        if (!run) return { result: failure(error), followUp: noFollowUp };
        // A failed commit may have written some stores (or part of one: the
        // world journal takes several writes). What was saved happened, so
        // its follow-ups still run; what wasn't goes again.
        const saved = committing ? await savedEvents(run) : () => false;
        const left = await discardCreated(run, saved);
        return {
            result: { ...failure(error), ...(left && { warnings: [left] }) },
            followUp: followUpOf(run, saved),
        };
    }
}

const eventKey = (ref: EventRef) => `${locKey(ref)}/${ref.eventId}`;

/** Which of the run's events were saved, read from the stores again (after a failed commit). */
async function savedEvents(run: Run): Promise<(ref: EventRef) => boolean> {
    const fresh = new UnitOfWork(run.env.stores);
    const saved = new Set<string>();
    for (const { savedWith } of [
        ...run.followUps,
        ...run.cleanups,
        ...run.created,
        ...run.notices,
    ]) {
        const item = await fresh.find(savedWith);
        if (item?.history.some((e) => e.id === savedWith.eventId))
            saved.add(eventKey(savedWith));
    }
    return (ref) => saved.has(eventKey(ref));
}

/**
 * The follow-up of a run: the effects whose events were `saved`. Until it
 * has run and its failures are recorded, a revert (or move) of an item
 * whose milestone actions it carries out is refused (see
 * `CommandEnv.followUpsRunning`), so an undo macro never runs before (or
 * alongside) what it undoes, nor for a macro that failed.
 */
function followUpOf(
    run: Run,
    saved: (ref: EventRef) => boolean,
): PreparedCommand["followUp"] {
    const followUps = run.followUps.filter((f) => saved(f.savedWith));
    const cleanups = run.cleanups.filter((c) => saved(c.savedWith));
    const notices = run.notices.filter((n) => saved(n.savedWith));
    if (followUps.length + cleanups.length + notices.length === 0)
        return noFollowUp;
    const release = holdReverts(run.env.followUpsRunning, [
        ...new Set(
            followUps.flatMap((f) => (f.action ? [locKey(f.action)] : [])),
        ),
    ]);
    const { env } = run;
    return async (
        record = (failures) => recordFailedActions(failures, env),
    ) => {
        try {
            const failures = await runFollowUps(followUps, cleanups, notices);
            if (failures.some((f) => f.action)) {
                try {
                    await record(failures);
                } catch (error) {
                    failures.push({ message: errorText(error), action: null });
                }
            }
            return failures;
        } finally {
            release();
        }
    };
}

/**
 * Longest a run's follow-ups hold back reverts of their items: a macro
 * that never finishes mustn't block them for good.
 */
const FOLLOW_UP_HOLD_MS = 5 * 60_000;

/**
 * Count the items at `keys` in `running` (see `CommandEnv.followUpsRunning`)
 * until the returned function is called, or for FOLLOW_UP_HOLD_MS at most.
 */
function holdReverts(
    running: Map<string, number> | undefined,
    keys: string[],
): () => void {
    if (!running || keys.length === 0) return () => {};
    for (const key of keys) running.set(key, (running.get(key) ?? 0) + 1);
    let held = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
        if (!held) return;
        held = false;
        clearTimeout(timer);
        for (const key of keys) {
            const left = (running.get(key) ?? 1) - 1;
            if (left > 0) running.set(key, left);
            else running.delete(key);
        }
    };
    timer = setTimeout(() => {
        console.warn(
            `downtime-dnd5e | Milestone macros or announcements for ${keys.join(", ")} still running after ${FOLLOW_UP_HOLD_MS / 60_000} minutes; reverting or moving these items is allowed again.`,
        );
        release();
    }, FOLLOW_UP_HOLD_MS);
    return release;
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
        command.type === "ADD_FROM_COMPENDIUM" ||
        (command.type === "TRANSFER" && command.mode === "COPY")
    ) {
        const target =
            command.type === "TRANSFER" ? command.dest : command.store;
        const items = (await run.uow.itemsIfExists(target)) ?? [];
        return items.some((i) => i.id.startsWith(prefix))
            ? duplicate([])
            : null;
    }
    if (command.type === "MOVE_METHOD") {
        // A copy (or a method whose id was taken there) gets a derived id.
        const target = await run.uow.find({
            store: command.dest,
            itemId: command.destItemId,
        });
        return target?.methods.some((m) => m.id.startsWith(prefix))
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

/** Follow-ups, then cleanups; each failure is collected, not thrown (notices with them). */
async function runFollowUps(
    followUps: readonly FollowUp[],
    cleanups: readonly Cleanup[],
    notices: Run["notices"],
): Promise<FollowUpFailure[]> {
    const failed: FollowUpFailure[] = notices.map(({ message }) => ({
        message,
        action: null,
    }));
    const effects = [
        ...followUps,
        ...cleanups.map(({ effect }) => ({ effect, action: null })),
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

/**
 * A failed command takes back the documents it created whose events weren't
 * saved. Resolves to what to tell the user if some couldn't be (along with
 * the command's own error), else null.
 */
async function discardCreated(
    run: Run,
    saved: (ref: EventRef) => boolean,
): Promise<LocalizedText | null> {
    const unsaved = run.created
        .filter(({ savedWith }) => !saved(savedWith))
        .map(({ uuid }) => uuid);
    if (unsaved.length === 0) return null;
    try {
        await run.env.effects.deleteDocuments(unsaved);
        return null;
    } catch (error) {
        console.warn(
            `downtime-dnd5e | A failed command couldn't delete all the documents it made: ${unsaved.join(", ")}`,
            error,
        );
        return localized("downtime-dnd5e.Error.CommandLeftDocuments", {
            error: errorText(error),
        });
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
            const expected = command.expectedEventId;
            if (expected !== undefined) {
                const item = await run.uow.get(loc);
                // An edit's SET goes with the edit (see latestProgressEvent).
                if (
                    effectiveEvents(item.history).some(
                        (e) => e.id === expected && isEditSet(e),
                    )
                )
                    throw new CommandError(
                        "BLOCKED",
                        localized("downtime-dnd5e.Error.EditNotRevertable"),
                    );
                if (latestProgressEvent(item)?.id !== expected)
                    throw new CommandError(
                        "BLOCKED",
                        localized("downtime-dnd5e.Error.RevertTargetChanged"),
                    );
            }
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
        case "ADD_FROM_COMPENDIUM":
            return addFromCompendium(run, command);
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
            await settleEdit(run, loc, item);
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
    for (const { milestone, batchAt } of detectFirings(
        updated.milestones,
        before,
        after,
        state.milestoneFires,
        state.peak,
        state.paidThrough,
    )) {
        await fireMilestone(
            run,
            loc,
            milestone,
            event,
            actorUuid,
            chain,
            batchAt,
        );
    }
    return event;
}

/**
 * After the GM edits an item (`previous` → as saved), record what the edit
 * did to its progress as a SET (reason BOUNDS), so the fold, the history and
 * milestones agree:
 * - Changed bounds that move the value shown clamp progress, from the value
 *   shown under the old ones. Milestones the clamp passes fire as for a
 *   GM's SET to that value (raising the minimum pays the batches and fires
 *   the CROSS milestones it jumps over).
 * - "Mark complete" milestones the edit moved or added at or below
 *   progress fire once, as if progress had crossed them (`catchUpOnEdit`):
 *   lowering the target below progress completes the item. Other
 *   milestones there wait for progress to cross them (`waitingOnEdit`);
 *   EXACT ones fire only when the clamp moves progress onto them, and
 *   EVERY ones don't catch up, so batches already reached stay paid once.
 * No SET when neither happens. It doesn't restart the repeating count
 * (`restartsCount`), so batches above a lowered maximum don't pay twice.
 * It clamps into the edited bounds (`SetEventData.bounds`) and isn't
 * reverted on its own (`latestProgressEvent`).
 */
async function settleEdit(
    run: Run,
    loc: ItemLocation,
    previous: TrackedItemData,
): Promise<void> {
    const item = await run.uow.get(loc);
    const state = deriveState(item);
    // Only changed bounds move the value shown (progress data stays as it was).
    const shownBefore = deriveState(previous).value;
    const moves = state.value !== shownBefore;
    const catchUp = (now: TrackedItemState) =>
        catchUpOnEdit(
            previous.milestones,
            item.milestones,
            now.value,
            now.milestoneFires,
            now.completed,
        );
    if (!moves && catchUp(state).length === 0) return;

    const actorUuid = storeActor(loc.store);
    const chain: Chain = new Set([locKey(loc)]);
    const who = await contributor(run, actorUuid);
    const set = await recordProgress<SetEventData>(
        run,
        loc,
        actorUuid,
        chain,
        (current) => ({
            ...eventBase(run.env.randomId(), run.env.now(), who),
            kind: "SET",
            reason: "BOUNDS",
            value: current.value,
            before: moves ? shownBefore : current.value,
            bounds: { min: item.progress.min, max: item.progress.max },
        }),
    );
    // Not those the clamp itself just fired (one a raised minimum jumped
    // over), nor any once that completed the item.
    for (const milestone of catchUp(deriveState(await run.uow.get(loc))))
        await fireMilestone(run, loc, milestone, set, actorUuid, chain, null);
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

async function needsApproval(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    item: TrackedItemData,
    action: MilestoneAction,
    actorUuid: string | null,
    causeSeq: number,
): Promise<boolean> {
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
    // An actor's store is flags its owners can write (its approval setting
    // too): what it would have the GM do beyond them waits for a GM.
    if (
        !run.user.isGM &&
        loc.store.kind === "ACTOR" &&
        (await reachesBeyondUser(
            run,
            loc,
            milestone,
            action,
            actorUuid,
            causeSeq,
        ))
    )
        return true;
    const policy =
        item.approval === "WORLD_DEFAULT"
            ? run.env.approvalDefault()
            : item.approval;
    // A GM triggering the milestone is the approval.
    return policy === "GM" && !run.user.isGM;
}

/**
 * Whether an action would reach beyond what the triggering user owns: a
 * macro (run as the GM) its GMs haven't allowed for actors' items, the
 * world store, actors (and their stores) the user doesn't own, or a
 * document to grant or apply the user can't see (the GM reads it for
 * them). An action that would fail anyway doesn't count (it's recorded as
 * failed when run).
 */
async function reachesBeyondUser(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    action: MilestoneAction,
    actorUuid: string | null,
    causeSeq: number,
): Promise<boolean> {
    const owns = (uuid: string) => run.env.actors.isOwner(uuid, run.user.id);
    const ownsRecipients = async (recipient: Recipient | null) => {
        if (!recipient) return true;
        let uuids: string[];
        try {
            uuids = await resolveRecipients(
                run,
                loc,
                milestone,
                recipient,
                actorUuid,
                causeSeq,
            );
        } catch {
            return true;
        }
        return (await Promise.all(uuids.map(owns))).every(Boolean);
    };
    switch (action.kind) {
        case "MACRO":
            return !(await run.env.documents.macroAllowsActorItems(
                action.macroUuid,
            ));
        case "GRANT_ITEM":
        case "APPLY_EFFECT":
            return (
                (await run.env.documents.hiddenFrom(
                    action.sourceUuid,
                    run.user.id,
                )) || !(await ownsRecipients(action.recipient))
            );
        case "ADD_TRACKED_ITEM":
            if (action.store === "SAME") return false;
            if (action.store === "WORLD") return true;
            return !(await ownsRecipients(action.recipient));
        case "ADJUST_PROGRESS": {
            const target = await locateRef(run, loc, action.ref, actorUuid);
            if (!target || storeKey(target.store) === storeKey(loc.store))
                return false;
            return (
                target.store.kind === "WORLD" ||
                !(await owns(target.store.actorUuid))
            );
        }
        default:
            return false;
    }
}

/**
 * A held action as it fires: what a GM approving it approves, and what then
 * runs (see `HeldAction`).
 */
async function heldAction(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    action: MilestoneAction,
    actorUuid: string | null,
    causeSeq: number,
): Promise<HeldAction> {
    const recipient = actionRecipient(action);
    const hasRecipients =
        recipient !== null &&
        (action.kind !== "ADD_TRACKED_ITEM" ||
            action.store === "RECIPIENT_ACTOR");
    let recipientUuids: string[] = [];
    if (hasRecipients)
        try {
            recipientUuids = await resolveRecipients(
                run,
                loc,
                milestone,
                recipient,
                actorUuid,
                causeSeq,
            );
        } catch (error) {
            // None: approving it fails, as running it now would.
            if (!(error instanceof CommandError)) throw error;
        }
    return {
        action: structuredClone(action),
        triggeringActorUuid: actorUuid,
        recipientUuids,
        ...(action.kind === "ADJUST_PROGRESS" && {
            target: await locateRef(run, loc, action.ref, actorUuid),
        }),
    };
}

async function fireMilestone(
    run: Run,
    loc: ItemLocation,
    milestone: MilestoneData,
    cause: ProgressEventData,
    actorUuid: string | null,
    chain: Chain,
    batchAt: number | null,
): Promise<MilestoneEventData> {
    const item = await run.uow.get(loc);
    const results: MilestoneActionResult[] = [];
    const deferred: DeferredEffect[] = [];
    // Known before the actions run: what they make elsewhere names it.
    const eventId = run.env.randomId();
    const firing = {
        milestoneEventId: eventId,
        holder: { store: loc.store, itemId: loc.itemId, eventId },
    };
    for (const action of milestone.actions) {
        if (
            await needsApproval(
                run,
                loc,
                milestone,
                item,
                action,
                actorUuid,
                cause.seq,
            )
        ) {
            results.push({
                ...blankResult(action, "PENDING_APPROVAL"),
                held: await heldAction(
                    run,
                    loc,
                    milestone,
                    action,
                    actorUuid,
                    cause.seq,
                ),
            });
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
                firing,
            ),
        );
    }
    const event = await run.uow.append<MilestoneEventData>(loc, {
        ...eventBase(eventId, run.env.now(), await contributor(run, actorUuid)),
        kind: "MILESTONE",
        milestoneId: milestone.id,
        causeEventId: cause.id,
        actions: results,
        milestone: {
            label: milestone.label,
            at: milestone.at,
            revertWithCause: milestone.revertWithCause,
        },
        ...(batchAt !== null && { batchAt }),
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
    const savedWith = { store: loc.store, itemId: loc.itemId, eventId };
    for (const { actionId, effect } of deferred)
        run.followUps.push({
            effect,
            action: { ...savedWith, actionId },
            savedWith,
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
    /** The MILESTONE event it fires in, and the event that will hold its result. */
    firing: { milestoneEventId: Id; holder: EventRef },
    /**
     * ADJUST_PROGRESS approved: the item it adjusts, as found when it fired
     * (null: none was). Undefined: found now.
     */
    heldTarget?: ItemLocation | null,
): Promise<MilestoneActionResult> {
    const result = blankResult(action, "APPLIED");
    const item = await run.uow.get(loc);
    const defer = (effect: Effect) =>
        deferred.push({ actionId: action.id, effect });
    /** What it makes elsewhere names it, so a revert undoes only that. */
    const cause: ActionCause = {
        store: loc.store,
        itemId: loc.itemId,
        milestoneEventId: firing.milestoneEventId,
        actionId: action.id,
    };
    // Where to go back to if it fails part-way (see the catch below).
    const checkpoint = run.uow.checkpoint();
    const marks = {
        created: run.created.length,
        followUps: run.followUps.length,
        notices: run.notices.length,
        deferred: deferred.length,
    };
    const ctx: ActionExecutionContext = {
        store: loc.store,
        item,
        milestoneId: milestone.id,
        action,
        triggeringActorUuid: actorUuid,
    };
    const recipients = async (recipient: Recipient) => {
        if (!pickedRecipients)
            return resolveRecipients(
                run,
                loc,
                milestone,
                recipient,
                actorUuid,
                causeSeq,
            );
        if (pickedRecipients.length === 0)
            throw new CommandError(
                "FAILED",
                localized("downtime-dnd5e.Error.NoRecipients"),
            );
        return pickedRecipients;
    };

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
                                  cause,
                              )
                            : await run.env.effects.applyEffect(
                                  action.sourceUuid,
                                  uuid,
                                  documentId,
                                  cause,
                              );
                    result.createdUuids.push(...created);
                    run.created.push(
                        ...created.map((made) => ({
                            uuid: made,
                            savedWith: firing.holder,
                        })),
                    );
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
                    const created: TrackedItemData = {
                        ...instantiateTemplate(
                            action.template,
                            run.env.randomId(),
                        ),
                        createdBy: cause,
                    };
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
                const target =
                    heldTarget === undefined
                        ? await locateRef(run, loc, action.ref, actorUuid)
                        : await heldTargetNow(run, heldTarget);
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
                // A target found by id elsewhere (see heldTargetNow) may be an
                // item a player wrote into their own store: whatever its
                // milestones would do waits for the GM.
                const foundElsewhere =
                    !!heldTarget && locKey(target) !== locKey(heldTarget);
                const holdBefore = run.holdActions;
                if (foundElsewhere) run.holdActions = true;
                let event: AdjustEventData;
                try {
                    event = await recordProgress<AdjustEventData>(
                        run,
                        target,
                        actorUuid,
                        new Set([...chain, locKey(target)]),
                        (state, targetItem) => ({
                            ...eventBase(
                                run.env.randomId(),
                                run.env.now(),
                                who,
                            ),
                            kind: "ADJUST",
                            progress: computeDelta(
                                state.value,
                                action.delta,
                                targetItem.progress,
                            ),
                            cause,
                        }),
                    );
                } finally {
                    run.holdActions = holdBefore;
                }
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
        // Nothing of a failed action stays: not what it made for earlier
        // recipients or stores, nor what its adjustment fired elsewhere.
        run.uow.restore(checkpoint);
        run.followUps.length = marks.followUps;
        run.notices.length = marks.notices;
        deferred.length = marks.deferred;
        const made = run.created.splice(marks.created).map((c) => c.uuid);
        return {
            ...result,
            status: "FAILED",
            message: errorText(error),
            // Only if they couldn't be deleted again: then they're on record.
            createdUuids: await deleteAgain(run, made),
            createdItems: [],
            adjustedEvent: null,
        };
    }
    return result;
}

/** Delete documents this command just made; resolves to those it couldn't. */
async function deleteAgain(run: Run, uuids: string[]): Promise<string[]> {
    if (uuids.length === 0) return [];
    try {
        await run.env.effects.deleteDocuments(uuids);
        return [];
    } catch {
        return uuids;
    }
}

/**
 * Where a held adjustment's target is now: where it was when the action
 * fired, or else the one store that now has an item with its id (it
 * moved, and the move couldn't point the hold at it: nothing the move
 * loaded named this holder). Never an item with another id; null if it's
 * gone, or if several stores have that id. A player could still write an
 * item with that id into their own store, so the caller holds whatever the
 * found item's milestones do for approval.
 */
async function heldTargetNow(
    run: Run,
    held: ItemLocation | null,
): Promise<ItemLocation | null> {
    if (!held) return null;
    if (await run.uow.find(held)) return held;
    const found: ItemLocation[] = [];
    for (const store of (await run.env.stores.storesWith?.(held.itemId)) ??
        []) {
        const location = { store, itemId: held.itemId };
        if (await run.uow.find(location)) found.push(location);
    }
    return found.length === 1 ? found[0]! : null;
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
    const configured = milestone?.actions.find(
        (a) => a.id === command.actionId,
    );
    // What runs is what fired, as it fired (see HeldAction), never the
    // config now: an actor's owners may have changed that since.
    const { held, ...pending } = current;
    const action = held?.action ?? configured;
    const cause = item.history.find(
        (e) => e.id === milestoneEvent.causeEventId,
    );
    const actorUuid = held
        ? held.triggeringActorUuid
        : (cause?.contributor.actorUuid ?? storeActor(loc.store));

    let result: MilestoneActionResult;
    const deferred: DeferredEffect[] = [];
    // Known before the action runs: what it makes is recorded on it.
    const eventId = run.env.randomId();
    if (!command.approved) {
        result = { ...pending, status: "REJECTED" };
    } else if (!milestone || !configured || !action) {
        result = {
            ...pending,
            status: "FAILED",
            message: localized("downtime-dnd5e.Error.MilestoneOrActionGone"),
        };
    } else if (!held && loc.store.kind === "ACTOR") {
        // Held before what it would do was recorded: only its config now
        // says, which the actor's owners can write.
        throw new CommandError(
            "BLOCKED",
            localized("downtime-dnd5e.Error.ApprovalNotRecorded"),
        );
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
        } else if (held && recipient) {
            picked = await existingActors(run, held.recipientUuids);
        }
        result = await executeAction(
            run,
            loc,
            milestone,
            action,
            actorUuid,
            new Set([locKey(loc)]),
            picked,
            // As of the firing, not of the approval. A firing a revert handed
            // to a later edit has a cause after it, so the firing bounds it.
            Math.min(
                cause?.seq ?? milestoneEvent.seq - 1,
                milestoneEvent.seq - 1,
            ),
            deferred,
            {
                milestoneEventId: milestoneEvent.id,
                holder: { store: loc.store, itemId: loc.itemId, eventId },
            },
            held?.target,
        );
    }

    const event = await run.uow.append<ApprovalEventData>(loc, {
        ...eventBase(eventId, run.env.now(), await contributor(run, null)),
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
        checkAdjustment: async (target, eventId, scheduled) =>
            checkAdjustmentOn(
                await run.uow.find(target),
                eventId,
                ctx,
                target,
                scheduled,
            ),
    };
    return ctx;
}

const sameCause = (a: ActionCause, b: ActionCause) =>
    storeKey(a.store) === storeKey(b.store) &&
    a.itemId === b.itemId &&
    a.milestoneEventId === b.milestoneEventId &&
    a.actionId === b.actionId;

/**
 * Whether reverting the item at `loc` may undo what its milestone action
 * `expected` made at `target`: if the target names the action that made it
 * (`recorded`), only if that's this one. Older data names none: then from
 * the world store (the GM's own) or within one store, but not from an
 * actor's store into another, as an actor's store is flags its owners can
 * write, so its history may point anywhere. (World history may have come
 * from an actor's store too, but a move keeps only what verifiably came
 * from its actions: see `verifiedSideEffects`.)
 */
function mayUndoAt(
    loc: ItemLocation,
    expected: ActionCause,
    target: ItemLocation,
    recorded: ActionCause | undefined,
): boolean {
    if (recorded) return sameCause(recorded, expected);
    return (
        loc.store.kind === "WORLD" ||
        storeKey(target.store) === storeKey(loc.store)
    );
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
    // Its milestone macros run after their command, outside the queue: an
    // undo macro must not run before (or alongside) what it undoes.
    if ((run.env.followUpsRunning?.get(locKey(loc)) ?? 0) > 0)
        throw new CommandError(
            "BLOCKED",
            localized("downtime-dnd5e.Error.FollowUpsRunning"),
        );
    const item = await run.uow.get(loc);
    const plan = await planRevert(item, revertContext(run));
    if (!plan) {
        // Only an edit's SET is left: it goes with the edit.
        if (effectiveEvents(item.history).some(isEditSet))
            throw new CommandError(
                "BLOCKED",
                localized("downtime-dnd5e.Error.EditNotRevertable"),
            );
        throw new CommandError(
            "INVALID",
            localized("downtime-dnd5e.Error.NothingToRevert"),
        );
    }
    if (!canRevert(plan))
        throw new CommandError(
            "BLOCKED",
            localized("downtime-dnd5e.Error.CannotRevert"),
            plan.blockers,
        );

    // Known before the steps: what runs once it's saved goes by it.
    const revertId = run.env.randomId();
    const savedWith = {
        store: loc.store,
        itemId: loc.itemId,
        eventId: revertId,
    };
    const causeOf = (step: MilestoneActionStep): ActionCause => ({
        store: loc.store,
        itemId: loc.itemId,
        milestoneEventId: step.milestoneEventId,
        actionId: step.actionId,
    });
    for (const step of plan.undo) {
        switch (step.kind) {
            case "DERIVED":
            case "NONE":
                break;
            case "DELETE_DOCUMENTS": {
                // Irreversible: only once the revert is saved, after the undo
                // macros; only documents marked as made by this action.
                const { uuids } = step;
                const createdFor = causeOf(step);
                if (uuids.length > 0)
                    run.cleanups.push({
                        effect: () =>
                            run.env.effects.deleteDocuments(uuids, createdFor),
                        savedWith,
                    });
                break;
            }
            case "DELETE_TRACKED_ITEMS":
                for (const created of step.items) {
                    const added = await run.uow.find(created);
                    if (!added) continue;
                    if (
                        !mayUndoAt(loc, causeOf(step), created, added.createdBy)
                    ) {
                        run.notices.push({
                            message: localized(
                                "downtime-dnd5e.Revert.KeptItem",
                                {
                                    item: added.name,
                                },
                            ),
                            savedWith,
                        });
                        continue;
                    }
                    await run.uow.remove(created);
                }
                break;
            case "REVERT_ADJUSTMENT": {
                // Steps come newest first, so an item this change wrote to
                // several times is reverted back one write at a time.
                const target = await run.uow.find(step.target);
                const adjusted = target?.history.find(
                    (e) => e.id === step.eventId,
                );
                // Nothing to undo (see checkAdjustmentOn): also if it was
                // never saved there (a commit that failed part-way).
                if (
                    !target ||
                    !adjusted ||
                    revertedEventIds(target.history).has(step.eventId)
                )
                    break;
                if (
                    !mayUndoAt(
                        loc,
                        causeOf(step),
                        step.target,
                        adjusted.kind === "ADJUST" ? adjusted.cause : undefined,
                    )
                ) {
                    run.notices.push({
                        message: localized(
                            "downtime-dnd5e.Revert.KeptAdjustment",
                            { item: target.name },
                        ),
                        savedWith,
                    });
                    break;
                }
                // The plan checked this; never leave a revert half done.
                if (latestProgressEvent(target)?.id !== step.eventId)
                    throw new CommandError(
                        "BLOCKED",
                        localized("downtime-dnd5e.Error.CannotRevert"),
                        [
                            {
                                kind: "ADJUSTMENT_NOT_LATEST",
                                target: step.target,
                                eventId: step.eventId,
                                milestoneEventId: step.milestoneEventId,
                                actionId: step.actionId,
                            },
                        ],
                    );
                await revertLatest(run, step.target, depth + 1);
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
                    savedWith,
                });
                break;
            }
        }
    }

    // Firings an edit since still reaches stay, as that edit's; edits that
    // recorded no SET get theirs now (see `RevertPlan.editSet`).
    let editSetId: Id | null = null;
    if (plan.editSet) {
        const who = await contributor(run, storeActor(loc.store));
        const set = await run.uow.append<SetEventData>(loc, {
            ...eventBase(run.env.randomId(), run.env.now(), who),
            kind: "SET",
            reason: "BOUNDS",
            ...plan.editSet,
        });
        editSetId = set.id;
    }
    if (plan.movedToEdits.length > 0)
        await run.uow.put(
            loc.store,
            moveFiringsToEdits(
                await run.uow.get(loc),
                plan.movedToEdits,
                editSetId,
            ),
        );
    // `append` assigns the real seq; revertEventFor needs a full base.
    const current = await run.uow.get(loc);
    return run.uow.append<RevertEventData>(
        loc,
        revertEventFor(plan, {
            id: revertId,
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
    // A moved item's history goes with it: not while its milestone macros
    // still run, whose failures are recorded where it was, and whose undo
    // macros a revert at its new place wouldn't wait for (see revertLatest).
    for (const entry of plan.entries) {
        const running = run.env.followUpsRunning?.get(
            locKey({ store: source, itemId: entry.sourceId }),
        );
        if (entry.mode === "MOVE" && (running ?? 0) > 0)
            throw new CommandError(
                "BLOCKED",
                localized("downtime-dnd5e.Error.MoveFollowUpsRunning", {
                    item:
                        sourceItems.find((i) => i.id === entry.sourceId)
                            ?.name ?? entry.sourceId,
                }),
            );
    }
    // Moved out of an actor's store: what its history says its actions
    // made elsewhere goes along only if it verifiably came from them.
    const create: TrackedItemData[] = [];
    for (const item of plan.result.create) {
        const entry = plan.entries.find((e) => e.destId === item.id);
        const original = sourceItems.find((i) => i.id === entry?.sourceId);
        create.push(
            source.kind === "ACTOR" && entry?.mode === "MOVE" && original
                ? keepVerified(
                      item,
                      await verifiedSideEffects(run, source, original),
                  )
                : item,
        );
    }
    // History in other actors' stores pointing at moved items follows them
    // too (the plan covers the source, destination and world): in the
    // stores their history names, so reverts there, or of the moved items
    // where they go, still find and verify what they made.
    const movedTo = new Map(
        plan.entries
            .filter((e) => e.mode === "MOVE")
            .map((e) => [e.sourceId, e.destId]),
    );
    const updateOther: { store: StoreRef; item: TrackedItemData }[] = [];
    if (movedTo.size > 0)
        for (const store of storesNamedBy(create, [source, dest, WORLD_STORE]))
            for (const original of (await run.uow.itemsIfExists(store)) ?? []) {
                const item = relocateHistory(original, source, dest, movedTo);
                if (item !== original) updateOther.push({ store, item });
            }

    // Everything written must parse cleanly, as on create.
    for (const item of [
        ...create,
        ...plan.result.updateSource,
        ...plan.result.updateDest,
        ...plan.result.updateWorld,
        ...updateOther.map((other) => other.item),
    ]) {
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
    for (const item of create) await run.uow.put(dest, item);
    // History pointing at moved items follows them (see relocateHistory).
    for (const item of plan.result.updateDest) await run.uow.put(dest, item);
    for (const item of plan.result.updateWorld)
        await run.uow.put(WORLD_STORE, item);
    for (const item of plan.result.updateSource)
        await run.uow.put(source, item);
    for (const { store, item } of updateOther)
        try {
            await run.uow.put(store, item);
        } catch (error) {
            // A read-only store keeps its links: reverts there or of the
            // moved items then keep what they can't verify.
            if (!(error instanceof CommandError && error.code === "LOCKED"))
                throw error;
        }
    for (const itemId of plan.result.remove)
        await run.uow.remove({ store: source, itemId });
    remarkMovedDocuments(run, source, dest, plan.entries, create);

    return {
        eventIds: [],
        transferred: Object.fromEntries(
            plan.entries.map((e) => [e.sourceId, e.destId]),
        ),
    };
}

/**
 * Documents the milestone actions of moved items made are marked with where
 * the item was (see `ActionEffects.grantItem`). Once the move is saved,
 * they're marked with where it is now, so reverting it there still deletes
 * them.
 */
function remarkMovedDocuments(
    run: Run,
    source: StoreRef,
    dest: StoreRef,
    entries: TransferPlan["entries"],
    created: readonly TrackedItemData[],
): void {
    if (storeKey(source) === storeKey(dest)) return;
    for (const entry of entries) {
        if (entry.mode !== "MOVE") continue;
        const item = created.find((i) => i.id === entry.destId);
        for (const event of item?.history ?? []) {
            for (const [
                milestoneEventId,
                { actionId, createdUuids },
            ] of resultsIn(event)) {
                if (createdUuids.length === 0) continue;
                const from: ActionCause = {
                    store: source,
                    itemId: entry.sourceId,
                    milestoneEventId,
                    actionId,
                };
                const to = { ...from, store: dest, itemId: entry.destId };
                run.cleanups.push({
                    effect: () =>
                        run.env.effects.remarkDocuments(createdUuids, from, to),
                    savedWith: {
                        store: dest,
                        itemId: entry.destId,
                        eventId: event.id,
                    },
                });
            }
        }
    }
}

/** The milestone action results an event holds, each with the MILESTONE event its action fired in. */
function resultsIn(event: HistoryEventData): [Id, MilestoneActionResult][] {
    if (event.kind === "MILESTONE")
        return event.actions.map((result) => [event.id, result]);
    if (event.kind === "APPROVAL")
        return [[event.milestoneEventId, event.result]];
    return [];
}

/** What a milestone action result says it made elsewhere that verifiably came from it. */
interface Verified {
    uuids: ReadonlySet<string>;
    /** One per entry of `createdItems`. */
    items: readonly boolean[];
    adjusted: boolean;
}

/**
 * What the history of `item`, moving out of the actor's store `store`,
 * says its milestone actions made elsewhere, checked against what's there:
 * documents marked as made by the action (see `DocumentLookup.madeFor`),
 * tracked items naming it as what added them, adjustments naming it as
 * their cause. The store is flags its owners can write, so its history may
 * name anything, which a revert where the item goes (the world store, the
 * GM's own) would otherwise undo. By `${eventId}:${actionId}` of the event
 * holding the result.
 */
async function verifiedSideEffects(
    run: Run,
    store: StoreRef,
    item: TrackedItemData,
): Promise<Map<string, Verified>> {
    const verified = new Map<string, Verified>();
    for (const event of item.history)
        for (const [milestoneEventId, result] of resultsIn(event)) {
            const cause: ActionCause = {
                store,
                itemId: item.id,
                milestoneEventId,
                actionId: result.actionId,
            };
            const uuids =
                result.createdUuids.length > 0
                    ? await run.env.documents.madeFor(
                          result.createdUuids,
                          cause,
                      )
                    : [];
            const items: boolean[] = [];
            for (const location of result.createdItems) {
                const added = await run.uow.find(location);
                items.push(
                    !!added?.createdBy && sameCause(added.createdBy, cause),
                );
            }
            let adjusted = false;
            const written = result.adjustedEvent;
            if (written) {
                const target = await run.uow.find(written);
                const adjustment = target?.history.find(
                    (e) => e.id === written.eventId,
                );
                adjusted =
                    adjustment?.kind === "ADJUST" &&
                    !!adjustment.cause &&
                    sameCause(adjustment.cause, cause);
            }
            verified.set(`${event.id}:${result.actionId}`, {
                uuids: new Set(uuids),
                items,
                adjusted,
            });
        }
    return verified;
}

/**
 * The moved item (as planned: its history relocated, entry for entry)
 * keeping only what `verifiedSideEffects` verified. Its progress history
 * stays as it is.
 */
function keepVerified(
    item: TrackedItemData,
    verified: ReadonlyMap<string, Verified>,
): TrackedItemData {
    const cut = (
        eventId: Id,
        result: MilestoneActionResult,
    ): MilestoneActionResult => {
        const kept = verified.get(`${eventId}:${result.actionId}`);
        return {
            ...result,
            createdUuids: result.createdUuids.filter(
                (uuid) => !!kept?.uuids.has(uuid),
            ),
            createdItems: result.createdItems.filter(
                (_, i) => !!kept?.items[i],
            ),
            adjustedEvent: kept?.adjusted ? result.adjustedEvent : null,
        };
    };
    return {
        ...item,
        history: item.history.map((event) => {
            if (event.kind === "MILESTONE")
                return {
                    ...event,
                    actions: event.actions.map((r) => cut(event.id, r)),
                };
            if (event.kind === "APPROVAL")
                return { ...event, result: cut(event.id, event.result) };
            return event;
        }),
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

/** Copies of the downtimes saved in journal entries, with new ids; references among them follow. */
async function addFromCompendium(
    run: Run,
    command: AddFromCompendiumCommand,
): Promise<Outcome> {
    const { store } = command;
    const { documents, randomId, actors } = run.env;
    const uuids = [...new Set(command.uuids)];
    if (store.kind === "WORLD") requireGM(run);
    else if (!run.user.isGM) {
        if (!(await actors.isOwner(store.actorUuid, run.user.id)))
            throw new CommandError(
                "FORBIDDEN",
                localized("downtime-dnd5e.Error.NotOwner"),
            );
        for (const uuid of uuids)
            if (!(await documents.playerMayAdd(uuid, run.user.id)))
                throw new CommandError(
                    "FORBIDDEN",
                    localized("downtime-dnd5e.Compendium.NotForPlayers"),
                );
    }
    const items: TrackedItemData[] = [];
    const categories: CategoryData[] = [];
    for (const uuid of uuids) {
        const saved = await documents.savedDowntime(uuid);
        if (!saved)
            throw new CommandError(
                "INVALID",
                localized("downtime-dnd5e.Compendium.Unreadable"),
            );
        const { item, category, modifiedTime } = saved;
        let categoryId: Id | null = null;
        if (category) {
            const known = categories.find((c) => c.name === category.name);
            categoryId = known?.id ?? randomId();
            if (!known) categories.push({ id: categoryId, ...category });
        }
        items.push({
            ...item,
            categoryId,
            // Players couldn't see what they just added.
            hidden: item.hidden && run.user.isGM,
            source: { uuid, modifiedTime },
        });
    }
    const plan = planImport(
        { items: withNewIds(items, randomId), categories },
        await run.uow.items(store),
        await run.uow.categories(store),
        randomId,
    );
    if (plan.destCategories)
        await run.uow.setCategories(store, plan.destCategories);
    for (const item of plan.create) await run.uow.put(store, item);
    return { eventIds: [], imported: plan.create.length };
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
