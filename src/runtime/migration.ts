/**
 * V1 → V3 migration runner.
 *
 * V3 data is written under new keys (actor flag `store`, the world journal);
 * the V1 flags and settings are never modified, so they double as the backup.
 */
import { CONSTANTS } from "../constants";
import { Logger } from "../foundry/Logger";
import { upgradePreV1 } from "../model/storage/migrate/preV1";
import {
    migrateV1Category,
    migrateV1Item,
    migratedValueMatches,
    type V1MigrationContext,
} from "../model/storage/migrate/v1";
import type { Issue } from "../model/storage/normalize/fields";
import {
    encodeTrackedItem,
    type StoredActorCollection,
} from "../model/storage/storage";
import type { CategoryData, TrackedItemData } from "../types/data";
import { SCHEMA_VERSION } from "../model/storage/schema";
import { toolKeyOf } from "../dnd5e/actors";
import { abilityLabel, skillLabel, toolLabel } from "../dnd5e/config";
import {
    type Actor,
    actorFlags,
    isTokenActor,
    ownActorFlags,
    worldActors,
} from "../foundry/actors";
import { replaceInUpdate, updateDocument } from "../foundry/documents";
import { onHook } from "../foundry/hooks";
import { localize, localizeText } from "../foundry/i18n";
import { localized } from "../lib/text";
import { isRecord } from "../lib/values";
import { macroByName } from "../foundry/macros";
import { notifyInfo, notifyWarn } from "../foundry/notifications";
import { getSetting } from "../foundry/settings";
import { isActiveGM, userByName } from "../foundry/users";
import { randomId } from "../foundry/utils";
import { runExclusive } from "./relay";
import { createWorldJournal, getWorldJournal } from "./stores";

export interface MigrationReport {
    items: TrackedItemData[];
    categories: CategoryData[];
    issues: { itemId: string | null; issue: Issue }[];
}

const ROLL_PREFIX = () => `${localize("downtime-dnd5e.Roll")} `;

function labelFor(style: string, key: string | null): string {
    switch (style) {
        case "ABILITY":
            return `${ROLL_PREFIX()}${key ? abilityLabel(key) : key}`;
        case "SKILL":
            return `${ROLL_PREFIX()}${key ? skillLabel(key) : key}`;
        case "TOOL":
            return `${ROLL_PREFIX()}${key ? toolLabel(key) : key}`;
        case "MACRO":
            return key ?? localize("downtime-dnd5e.MethodKind.MACRO");
        default:
            return localize("downtime-dnd5e.ProgressionStyleFixed");
    }
}

export function migrationContext(actor: Actor | null): V1MigrationContext {
    return {
        randomId,
        actor: actor ? { uuid: actor.uuid!, name: actor.name ?? null } : null,
        resolveUser: (name) => userByName(name),
        resolveToolKey: (toolItemId) => toolKeyOf(actor, toolItemId),
        resolveMacroUuid: (name) => macroByName(name)?.uuid ?? null,
        methodName: labelFor,
        t: localize,
        isMethodAction: (actionName, style) => {
            if (actionName.startsWith(ROLL_PREFIX())) return true;
            // V1 logged fixed increments under the style's name ("Fixed Value").
            if (style === "FIXED") return actionName === labelFor(style, null);
            // V1 logged macro uses as "Macro", in English.
            if (style === "MACRO") return actionName === "Macro";
            return false;
        },
        now: () => Date.now(),
    };
}

export function migrateV1Data(
    rawItems: unknown,
    rawCategories: unknown,
    actor: Actor | null,
): MigrationReport {
    const ctx = migrationContext(actor);
    const report: MigrationReport = { items: [], categories: [], issues: [] };
    const seen = new Set<string>();
    /**
     * A record the conversion fails on is left out and reported, rather
     * than failing the whole store (its V1 data is kept as it was).
     */
    const convert = <T>(raw: unknown, path: string, fn: () => T): T | null => {
        try {
            return fn();
        } catch (error) {
            report.issues.push({
                itemId:
                    isRecord(raw) && typeof raw.id === "string" ? raw.id : null,
                issue: {
                    severity: "fatal",
                    path,
                    message: localized("downtime-dnd5e.Data.V1RecordFailed", {
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    }),
                },
            });
            return null;
        }
    };
    const rawItemList: unknown[] = Array.isArray(rawItems) ? rawItems : [];
    for (const [index, raw] of rawItemList.entries()) {
        const converted = convert(raw, `items[${index}]`, () => {
            const source = upgradePreV1(raw, ctx.randomId);
            const result = migrateV1Item(source, ctx);
            return {
                result,
                matches:
                    !result.value || migratedValueMatches(result.value, source),
            };
        });
        if (!converted) continue;
        const { result, matches } = converted;
        const itemId = result.value?.id ?? null;
        for (const issue of result.issues)
            report.issues.push({ itemId, issue });
        if (!result.value) continue;
        if (seen.has(result.value.id)) result.value.id = ctx.randomId();
        seen.add(result.value.id);
        if (!matches) {
            report.issues.push({
                itemId,
                issue: {
                    severity: "quarantined",
                    path: "progress",
                    message: localized("downtime-dnd5e.Data.V1ValueMismatch"),
                },
            });
        }
        report.items.push(result.value);
    }
    const rawCategoryList: unknown[] = Array.isArray(rawCategories)
        ? rawCategories
        : [];
    for (const [index, raw] of rawCategoryList.entries()) {
        const result = convert(raw, `categories[${index}]`, () =>
            migrateV1Category(raw, ctx.randomId, ctx.t),
        );
        if (result?.value) report.categories.push(result.value);
    }
    return report;
}

export function actorCollection(
    report: MigrationReport,
): StoredActorCollection {
    return {
        schemaVersion: SCHEMA_VERSION,
        items: Object.fromEntries(
            report.items.map((item) => [item.id, encodeTrackedItem(item)]),
        ),
        order: report.items.map((item) => item.id),
        categories: report.categories,
    };
}

/**
 * The module flags an actor holds *itself*. For unlinked token actors that is
 * the token's ActorDelta, not the merged view: a token inherits the base
 * actor's V3 store, but V1 wrote the token's own progress into its delta.
 */
export function ownModuleFlags(
    actor: Actor,
): Record<string, unknown> | undefined {
    return ownActorFlags(actor, CONSTANTS.MODULE_ID);
}

/** Flag key holding this actor's own V3 store. */
export function storeFlagKey(actor: Actor): string {
    return isTokenActor(actor)
        ? CONSTANTS.FLAGS.tokenStore
        : CONSTANTS.FLAGS.store;
}

export function hasOwnV3Store(actor: Actor): boolean {
    return !!ownModuleFlags(actor)?.[storeFlagKey(actor)];
}

/** The V1 data an actor holds itself (migrated or not), or null. */
export function v1ActorData(
    actor: Actor,
): { items: unknown; categories: unknown } | null {
    const own = ownModuleFlags(actor);
    if (!own || !Array.isArray(own[CONSTANTS.FLAGS.trainingItems])) return null;
    const merged = actorFlags(actor, CONSTANTS.MODULE_ID);
    return {
        items: own[CONSTANTS.FLAGS.trainingItems],
        categories:
            own[CONSTANTS.FLAGS.categories] ??
            merged?.[CONSTANTS.FLAGS.categories],
    };
}

/** V1 data of an actor that has no V3 store yet, or null. */
export function legacyActorData(
    actor: Actor,
): { items: unknown; categories: unknown } | null {
    return hasOwnV3Store(actor) ? null : v1ActorData(actor);
}

/** The migration notice points GMs at the console, so these are localized too. */
export function logIssues(where: string, issues: MigrationReport["issues"]) {
    const readable = (list: MigrationReport["issues"]) =>
        list.map(({ itemId, issue }) => ({
            itemId,
            severity: issue.severity,
            path: issue.path,
            message: localizeText(issue.message),
        }));
    const serious = issues.filter(({ issue }) => issue.severity !== "repaired");
    if (serious.length > 0)
        Logger.warn(
            localize("downtime-dnd5e.V3.MigrationIssues", {
                count: serious.length,
                where,
            }),
            false,
            readable(serious),
        );
    else if (issues.length > 0)
        Logger.debug(
            localize("downtime-dnd5e.V3.MigrationRepaired", {
                count: issues.length,
                where,
            }),
            readable(issues),
        );
    return serious.length;
}

/** V1 world data (items or categories) exists, migrated or not. */
export function worldHasV1Data(): boolean {
    const nonEmpty = (value: unknown) =>
        Array.isArray(value) && value.length > 0;
    return (
        nonEmpty(getSetting(CONSTANTS.SETTINGS.worldActivities)) ||
        nonEmpty(getSetting(CONSTANTS.SETTINGS.worldCategories))
    );
}

/**
 * GM, on ready. Idempotent. Runs in the GM's command queue, so no command
 * writes a store while it's being migrated.
 */
export function runMigration(): Promise<void> {
    return runExclusive(migrateStores);
}

/**
 * Run the migration again whenever this client becomes the active GM (a GM
 * leaving, or one joining or changing role): another GM may have left it
 * unfinished, or never run it.
 */
export function resumeMigrationWhenActiveGM(): void {
    let active = isActiveGM();
    const check = async () => {
        const wasActive = active;
        active = isActiveGM();
        if (!active || wasActive) return;
        try {
            await runMigration();
        } catch (error) {
            Logger.error("V3 migration failed", false, error);
        }
    };
    onHook("userConnected", () => void check());
    onHook("updateUser", () => void check());
}

/**
 * The migration itself, for callers already in the command queue (see
 * `runMigration`). Each store is migrated on its own: one that fails is
 * logged and left as it was (its V1 data untouched), and the rest go ahead.
 */
export async function migrateStores(): Promise<void> {
    let items = 0;
    let stores = 0;
    let issues = 0;
    let failed = 0;

    // Checked per store: if another GM becomes the active one meanwhile, it
    // migrates what's left (each store's own check makes that safe).
    const migrate = async (
        where: () => string,
        job: () => Promise<MigrationReport>,
    ) => {
        try {
            const report = await job();
            items += report.items.length;
            stores++;
            issues += logIssues(where(), report.issues);
        } catch (error) {
            failed++;
            Logger.error(`V3 migration of ${where()} failed`, false, error);
        }
    };

    // World: the journal's existence marks the world as migrated.
    if (isActiveGM() && !getWorldJournal()) {
        await migrate(
            () => localize("downtime-dnd5e.V3.WorldDowntimes"),
            async () => {
                const report = migrateV1Data(
                    getSetting(CONSTANTS.SETTINGS.worldActivities),
                    getSetting(CONSTANTS.SETTINGS.worldCategories),
                    null,
                );
                await createWorldJournal(report.items, report.categories);
                return report;
            },
        );
    }

    for (const actor of worldActors()) {
        if (!isActiveGM()) break;
        const legacy = legacyActorData(actor);
        if (!legacy) continue;
        await migrate(
            () => actor.name ?? actor.uuid!,
            async () => {
                const report = migrateV1Data(
                    legacy.items,
                    legacy.categories,
                    actor,
                );
                // Replaces the store whole: if two GMs' runs ever overlap, the
                // last one wins rather than their histories merging.
                const update: Record<string, unknown> = {};
                replaceInUpdate(
                    update,
                    `flags.${CONSTANTS.MODULE_ID}.${storeFlagKey(actor)}`,
                    actorCollection(report),
                );
                // Skipped by Foundry: not migrated (its V1 data stays as it was).
                if (!(await updateDocument(actor, update)))
                    throw new Error(
                        localize("downtime-dnd5e.Error.StoreWriteSkipped"),
                    );
                return report;
            },
        );
    }

    if (stores > 0) {
        const message = localize("downtime-dnd5e.V3.MigrationDone", {
            items,
            stores,
            issues,
        });
        if (issues > 0) notifyWarn(message);
        else notifyInfo(message);
    }
    if (failed > 0)
        notifyWarn(
            localize("downtime-dnd5e.V3.MigrationFailed", { count: failed }),
        );
}
