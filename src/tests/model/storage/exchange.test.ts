import { describe, expect, it } from "vite-plus/test";
import { t } from "../../helpers/i18n";
import {
    buildExport,
    detectImport,
    parseImport,
    planImport,
} from "../../../model/storage/exchange";
import type { V1MigrationContext } from "../../../model/storage/migrate/v1";
import { parseTrackedItem } from "../../../model/storage/normalize/item";
import { counterIds, item } from "../../helpers/fixtures";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";
import type {
    CategoryData,
    Requirement,
    SetEventData,
} from "../../../types/data";

const v1ctx = (): V1MigrationContext => ({
    randomId: counterIds("mig"),
    resolveToolKey: () => null,
    resolveMacroUuid: () => null,
    methodName: (style) => style,
    t,
    isMethodAction: (name) => name.startsWith("Roll "),
    now: () => 9_999,
});

/** A V1 item whose audit trail doesn't add up to its stored progress. */
const v1Item = {
    id: "v1item",
    name: "Train Athletics",
    img: "",
    category: "c1",
    progressionStyle: "FIXED",
    fixedIncrease: 1,
    progress: 4,
    completionAt: 10,
    changes: [],
};
const v1Category = { id: "c1", name: "Training", description: "" };

const cat: CategoryData = { id: "cat1", name: "Training", description: "" };

describe("export", () => {
    it("is always V3 and round-trips through import", () => {
        const items = [
            item({
                id: "a",
                categoryId: "cat1",
                history: new HistoryBuilder().method("e1", 2).events,
            }),
        ];
        const file = buildExport(
            items,
            [cat],
            new Date("2026-01-02T03:04:05Z"),
        );
        expect(file).toMatchObject({
            module: "downtime-dnd5e",
            schemaVersion: 3,
            exportedAt: "2026-01-02T03:04:05.000Z",
        });
        const imported = parseImport(JSON.parse(JSON.stringify(file)), {
            randomId: counterIds("x"),
            v1: v1ctx(),
        })!;
        expect(imported.format).toBe("V3");
        expect(imported.items).toEqual(items);
        expect(imported.categories).toEqual([cat]);
    });
});

describe("detectImport", () => {
    it("recognises the V1 formats and rejects anything else", () => {
        expect(detectImport({ items: [v1Item], categories: [] })?.format).toBe(
            "V1",
        );
        expect(detectImport([v1Item])?.format).toBe("V1");
        expect(
            detectImport({ value: JSON.stringify([v1Item]) })?.items,
        ).toHaveLength(1);
        expect(detectImport({ foo: 1 })).toBeNull();
        expect(detectImport([{ nope: true }])).toBeNull();
        expect(
            detectImport({
                module: "downtime-dnd5e",
                schemaVersion: 99,
                items: [],
            }),
        ).toBeNull();
    });
});

describe("parseImport (V1)", () => {
    it("migrates and reconciles with an IMPORT set", () => {
        const imported = parseImport(
            { items: [v1Item], categories: [v1Category] },
            { randomId: counterIds("x"), v1: v1ctx() },
        )!;
        expect(imported.format).toBe("V1");
        const [migrated] = imported.items;
        const set = migrated!.history.find(
            (e) => e.kind === "SET",
        ) as SetEventData;
        expect(set).toMatchObject({ reason: "IMPORT", value: 4 });
        expect(imported.categories.map((c) => c.name)).toEqual(["Training"]);
    });
});

describe("planImport", () => {
    const needs = (id: string): Requirement => ({
        id: "r",
        whenUnmet: "HIDE",
        hint: null,
        test: {
            kind: "PROGRESS",
            ref: { kind: "ITEM", id },
            op: "gte",
            value: 1,
        },
    });

    it("renames colliding ids, following references, and matches categories by name", () => {
        const plan = planImport(
            {
                items: [
                    item({
                        id: "a",
                        categoryId: "imported-cat",
                        requirements: [needs("b")],
                    }),
                    item({ id: "b", categoryId: "other-cat" }),
                ],
                categories: [
                    { id: "imported-cat", name: "Training", description: "" },
                    { id: "other-cat", name: "Crafting", description: "" },
                ],
            },
            [item({ id: "b" })],
            [cat],
            counterIds("new"),
        );
        expect(plan.renamed).toEqual({ b: "new1" });
        expect(plan.create.map((i) => [i.id, i.categoryId])).toEqual([
            ["a", "cat1"],
            ["new1", "other-cat"],
        ]);
        expect(plan.create[0]!.requirements[0]!.test).toMatchObject({
            ref: { id: "new1" },
        });
        expect(plan.destCategories?.map((c) => c.name)).toEqual([
            "Training",
            "Crafting",
        ]);
    });

    it("gives ids that can't be storage keys new ones, references following", () => {
        const history = new HistoryBuilder()
            .method("e.1", 5)
            .milestone("-=m", "ms1", "e.1")
            .approval("ok", "-=m", "a", true)
            .revert("r", "e.1", ["-=m"]).events;
        const plan = planImport(
            {
                items: [
                    item({ id: "a.b", history }),
                    item({ id: "c", requirements: [needs("a.b")] }),
                ],
                categories: [],
            },
            [],
            [],
            counterIds("new"),
        );
        expect(plan.renamed).toEqual({ "a.b": "new1" });
        expect(plan.create[1]!.requirements[0]!.test).toMatchObject({
            ref: { id: "new1" },
        });
        const events = plan.create[0]!.history;
        const ids = events.map((e) => e.id);
        expect(ids.every((id) => /^[A-Za-z0-9_-]+$/.test(id))).toBe(true);
        const [method, milestone, approval, revert] = events;
        expect(milestone).toMatchObject({ causeEventId: method!.id });
        expect(approval).toMatchObject({ milestoneEventId: milestone!.id });
        expect(revert).toMatchObject({
            targetEventId: method!.id,
            revertedMilestoneEventIds: [milestone!.id],
        });
    });

    it("drops links to what milestones created or changed where it was exported", () => {
        const done = {
            createdUuids: ["Actor.x.Item.granted"],
            createdItems: [
                { store: { kind: "WORLD" as const }, itemId: "made" },
            ],
            adjustedEvent: {
                store: { kind: "WORLD" as const },
                itemId: "other",
                eventId: "adj",
            },
        };
        const history = new HistoryBuilder()
            .method("e1", 5)
            .milestone("m1", "ms1", "e1", [
                { actionId: "a", kind: "GRANT_ITEM", ...done },
            ])
            .approval("ap", "m1", "a", true, done).events;
        const plan = planImport(
            { items: [item({ history })], categories: [] },
            [],
            [],
            counterIds("new"),
        );
        const [, milestone, approval] = plan.create[0]!.history;
        const cleared = {
            createdUuids: [],
            createdItems: [],
            adjustedEvent: null,
        };
        expect(milestone).toMatchObject({
            kind: "MILESTONE",
            actions: [{ actionId: "a", status: "APPLIED", ...cleared }],
        });
        expect(approval).toMatchObject({ kind: "APPROVAL", result: cleared });
    });

    it("marks what ran there as imported, and fails what was still held there", () => {
        const held = {
            action: {
                id: "grant",
                kind: "GRANT_ITEM" as const,
                sourceUuid: "Item.sword",
                quantity: 1,
                recipient: { type: "TRIGGERING_ACTOR" as const },
            },
            triggeringActorUuid: "Actor.exporter",
            recipientUuids: ["Actor.exporter"],
        };
        const history = new HistoryBuilder()
            .method("e1", 5)
            .milestone("m1", "ms1", "e1", [
                {
                    actionId: "macro",
                    kind: "MACRO",
                    undoMacroUuid: "Macro.undo",
                },
                {
                    actionId: "grant",
                    kind: "GRANT_ITEM",
                    status: "PENDING_APPROVAL",
                    held,
                },
                {
                    actionId: "decided",
                    kind: "GRANT_ITEM",
                    status: "PENDING_APPROVAL",
                    held: {
                        ...held,
                        action: { ...held.action, id: "decided" },
                    },
                },
            ])
            .approval("ap", "m1", "decided", true, {
                kind: "GRANT_ITEM",
            }).events;
        const plan = planImport(
            { items: [item({ history })], categories: [] },
            [],
            [],
            counterIds("new"),
        );
        const [, milestone, approval] = plan.create[0]!.history;
        expect(milestone).toMatchObject({
            actions: [
                { actionId: "macro", status: "APPLIED", imported: true },
                {
                    actionId: "grant",
                    status: "FAILED",
                    message: { key: "downtime-dnd5e.Import.HeldNotRun" },
                    imported: true,
                },
                // Decided there: its approval has the result.
                {
                    actionId: "decided",
                    status: "PENDING_APPROVAL",
                    imported: true,
                },
            ],
        });
        expect(
            milestone?.kind === "MILESTONE" &&
                milestone.actions.some((a) => "held" in a),
        ).toBe(false);
        expect(approval).toMatchObject({
            result: { status: "APPLIED", imported: true },
        });
        // Stored and read back, it stays marked.
        const read = parseTrackedItem(structuredClone(plan.create[0]), {
            randomId: counterIds("read"),
            t,
        });
        expect(read.value?.history[1]).toMatchObject({
            actions: [
                { imported: true },
                { imported: true },
                { imported: true },
            ],
        });
    });

    it("drops the actions named as having made the item or its adjustments", () => {
        const cause = {
            store: { kind: "WORLD" as const },
            itemId: "maker",
            milestoneEventId: "m1",
            actionId: "a",
        };
        const history = new HistoryBuilder()
            .adjust("adj", 1)
            .events.map((event) => ({ ...event, cause }));
        const plan = planImport(
            {
                items: [item({ history, createdBy: cause })],
                categories: [],
            },
            [],
            [],
            counterIds("new"),
        );
        expect(plan.create[0]).not.toHaveProperty("createdBy");
        expect(plan.create[0]!.history[0]).not.toHaveProperty("cause");
    });

    it("keeps every item when the file repeats an id; references mean the first", () => {
        const plan = planImport(
            {
                items: [
                    item({ id: "x", name: "First" }),
                    item({
                        id: "x",
                        name: "Second",
                        requirements: [needs("x")],
                    }),
                    item({ id: "y", requirements: [needs("x")] }),
                ],
                categories: [
                    { id: "c", name: "Training", description: "" },
                    { id: "c", name: "Crafting", description: "" },
                ],
            },
            [],
            [],
            counterIds("new"),
        );
        expect(plan.create.map((i) => [i.id, i.name])).toEqual([
            ["x", "First"],
            ["new1", "Second"],
            ["y", "Train Smith's Tools"],
        ]);
        // The second x's reference to its own id stays its own.
        expect(plan.create[1]!.requirements[0]!.test).toMatchObject({
            ref: { id: "new1" },
        });
        expect(plan.create[2]!.requirements[0]!.test).toMatchObject({
            ref: { id: "x" },
        });
        expect(plan.renamed).toEqual({});
        expect(plan.destCategories?.map((c) => c.name)).toEqual(["Training"]);
    });
});
