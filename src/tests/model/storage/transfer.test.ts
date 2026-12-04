import { describe, expect, it } from "vite-plus/test";
import {
    counterIds,
    item,
    milestone,
    skillMethod,
} from "../../helpers/fixtures";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";
import {
    planTransfer,
    refSites,
    storesNamedBy,
    type TransferInput,
} from "../../../model/storage/transfer";
import type {
    CategoryData,
    Requirement,
    TrackedItemData,
} from "../../../types/data";

const ACTOR_A = { kind: "ACTOR", actorUuid: "Actor.a" } as const;
const ACTOR_B = { kind: "ACTOR", actorUuid: "Actor.b" } as const;
const WORLD = { kind: "WORLD" } as const;

const needs = (id: string): Requirement => ({
    id: `req-${id}`,
    whenUnmet: "HIDE",
    hint: null,
    test: { kind: "PROGRESS", ref: { kind: "ITEM", id }, op: "gte", value: 1 },
});

const cat: CategoryData = { id: "cat1", name: "Crafting", description: "" };

/** a → (requires) b; c requires a; d adjusts b. */
function store(): TrackedItemData[] {
    return [
        item({
            id: "a",
            name: "A",
            categoryId: "cat1",
            requirements: [needs("b")],
            history: new HistoryBuilder().method("e1", 1).events,
        }),
        item({ id: "b", name: "B" }),
        item({ id: "c", name: "C", requirements: [needs("a")] }),
        item({
            id: "d",
            name: "D",
            milestones: [
                milestone({
                    actions: [
                        {
                            id: "adj",
                            kind: "ADJUST_PROGRESS",
                            ref: { kind: "ITEM", id: "b" },
                            delta: 1,
                        },
                    ],
                }),
            ],
        }),
    ];
}

const input = (patch: Partial<TransferInput> = {}): TransferInput => ({
    mode: "MOVE",
    source: ACTOR_A,
    dest: ACTOR_B,
    sourceItems: store(),
    sourceCategories: [cat],
    destItems: [],
    destCategories: [],
    worldItems: [],
    itemIds: ["a"],
    ...patch,
});

const plan = (patch: Partial<TransferInput> = {}, choices = {}) =>
    planTransfer(input(patch), choices, counterIds("new"));

describe("refSites", () => {
    it("finds requirement and ADJUST_PROGRESS references", () => {
        const [, , c, d] = store();
        expect(refSites(c!)).toEqual([
            { kind: "ITEM_REQUIREMENT", requirementId: "req-a", targetId: "a" },
        ]);
        expect(refSites(d!)).toEqual([
            {
                kind: "ACTION",
                milestoneId: "ms1",
                actionId: "adj",
                targetId: "b",
            },
        ]);
    });
});

describe("planTransfer", () => {
    it("moves dependencies and dependants along by default", () => {
        const p = plan();
        // A needs B; C needs A; D adjusts B, so it follows B.
        expect(p.entries.map((e) => [e.sourceId, e.why])).toEqual([
            ["a", "SELECTED"],
            ["b", "DEPENDENCY"],
            ["c", "INCOMING"],
            ["d", "INCOMING"],
        ]);
        expect(p.result.remove).toEqual(["a", "b", "c", "d"]);
        // The issues stay listed with their (default) choice, so they can be changed.
        expect(p.references.map((r) => [r.key, r.direction, r.choice])).toEqual(
            [
                ["a:req:req-b", "OUTGOING", "INCLUDE"],
                ["c:req:req-a", "INCOMING", "INCLUDE"],
                ["d:action:ms1:adj", "INCOMING", "INCLUDE"],
            ],
        );
        expect(p.result.create.find((i) => i.id === "a")!.history).toHaveLength(
            1,
        );
    });

    it("can copy a dependency instead, or remove the reference", () => {
        const copyDep = plan(
            {},
            {
                references: {
                    "a:req:req-b": "COPY_DEPENDENCY",
                    "c:req:req-a": "REMOVE",
                },
            },
        );
        expect(copyDep.entries.map((e) => [e.sourceId, e.mode])).toEqual([
            ["a", "MOVE"],
            ["b", "COPY"],
        ]);
        expect(copyDep.result.remove).toEqual(["a"]);
        expect(
            copyDep.result.updateSource.map((i) => [i.id, i.requirements]),
        ).toEqual([["c", []]]);

        const removed = plan(
            {},
            { references: { "a:req:req-b": "REMOVE", "c:req:req-a": "KEEP" } },
        );
        expect(removed.entries.map((e) => e.sourceId)).toEqual(["a"]);
        expect(removed.result.create[0]!.requirements).toEqual([]);
    });

    it("copies start fresh and keep links via renamed ids on collision", () => {
        const p = plan({
            mode: "COPY",
            itemIds: ["a", "b"],
            destItems: [item({ id: "b", name: "Other B" })],
        });
        // b collides; a's requirement follows the new id. Nothing is removed.
        const b = p.entries.find((e) => e.sourceId === "b")!;
        expect(b.destId).toBe("new1");
        const a = p.result.create.find((i) => i.name === "A")!;
        expect(a.history).toEqual([]);
        expect(a.requirements[0]!.test).toMatchObject({ ref: { id: "new1" } });
        expect(p.result.remove).toEqual([]);
        expect(p.references.every((r) => r.direction === "OUTGOING")).toBe(
            true,
        );
    });

    it("links up with a copy already in the destination", () => {
        const p = plan({
            mode: "COPY",
            destItems: [item({ id: "b", name: "B (copied earlier)" })],
        });
        expect(p.entries.map((e) => e.sourceId)).toEqual(["a"]);
        expect(p.result.create[0]!.requirements[0]!.test).toMatchObject({
            ref: { id: "b" },
        });
    });

    it("references into the world still resolve from an actor", () => {
        const p = plan({
            worldItems: [item({ id: "b", name: "World B" })],
            sourceItems: store().filter((i) => i.id !== "b"),
        });
        expect(p.references.filter((r) => r.direction === "OUTGOING")).toEqual(
            [],
        );
    });

    it("moving to the world keeps dependants working and switches OWNING_ACTOR", () => {
        const owner = item({
            id: "o",
            name: "Owned",
            milestones: [
                milestone({
                    actions: [
                        {
                            id: "g",
                            kind: "GRANT_ITEM",
                            sourceUuid: "Item.x",
                            quantity: 1,
                            recipient: { type: "OWNING_ACTOR" },
                        },
                    ],
                }),
            ],
        });
        const p = plan({
            dest: WORLD,
            sourceItems: [...store(), owner],
            itemIds: ["a", "o"],
        });
        expect(p.references.some((r) => r.direction === "INCOMING")).toBe(
            false,
        );
        expect(p.recipients).toHaveLength(1);
        const grant = p.result.create.find((i) => i.id === "o")!.milestones[0]!
            .actions[0]!;
        expect(grant).toMatchObject({
            recipient: { type: "TRIGGERING_ACTOR" },
        });

        const kept = plan(
            { dest: WORLD, sourceItems: [owner], itemIds: ["o"] },
            { recipients: { "o:recipient:ms1:g": "KEEP" } },
        );
        expect(kept.result.create[0]!.milestones[0]!.actions[0]).toMatchObject({
            recipient: { type: "OWNING_ACTOR" },
        });
    });

    it("maps categories by name, creating once or leaving uncategorised", () => {
        const existing = plan({
            destCategories: [{ id: "x", name: "Crafting", description: "" }],
            itemIds: ["b"],
            sourceItems: store().map((i) => ({ ...i, categoryId: "cat1" })),
        });
        expect(existing.result.create.every((i) => i.categoryId === "x")).toBe(
            true,
        );
        expect(existing.result.destCategories).toBeNull();

        const created = plan();
        expect(created.categories).toEqual([
            { name: "Crafting", choice: "CREATE" },
        ]);
        expect(created.result.destCategories).toEqual([cat]);

        const none = plan({}, { categories: { Crafting: "UNCATEGORISED" } });
        expect(
            none.result.create.find((i) => i.id === "a")!.categoryId,
        ).toBeNull();
        expect(none.result.destCategories).toBeNull();
    });

    it("puts the selected items in the chosen category (a drop's)", () => {
        const other: CategoryData = {
            id: "x",
            name: "Other",
            description: "",
        };
        const patch = {
            destCategories: [other],
            sourceItems: store().map((i) => ({ ...i, categoryId: "cat1" })),
        };
        const categoryOf = (p: ReturnType<typeof plan>, id: string) =>
            p.result.create.find((i) => i.id === id)!.categoryId;

        const into = plan(patch, { categoryId: "x" });
        expect(categoryOf(into, "a")).toBe("x");
        // b comes along as a's dependency: still matched by name.
        expect(categoryOf(into, "b")).toBe("cat1");
        expect(into.result.destCategories).toEqual([other, cat]);

        const uncategorised = plan(patch, { categoryId: null });
        expect(categoryOf(uncategorised, "a")).toBeNull();

        // Not one of the destination's: by name, as without a choice.
        const unknown = plan(patch, { categoryId: "gone" });
        expect(categoryOf(unknown, "a")).toBe("cat1");
    });

    it("points history at where moved items went, so reverts still undo them", () => {
        const at = (itemId: string) => ({ store: ACTOR_A, itemId });
        const sourceItems = [
            item({
                id: "a",
                history: new HistoryBuilder()
                    .method("e1", 5)
                    .milestone("m1", "ms1", "e1", [
                        {
                            actionId: "add",
                            kind: "ADD_TRACKED_ITEM",
                            createdItems: [at("made")],
                        },
                        {
                            actionId: "adj",
                            kind: "ADJUST_PROGRESS",
                            adjustedEvent: { ...at("b"), eventId: "x" },
                        },
                    ])
                    .approval("ap", "m1", "add", true, {
                        createdItems: [at("made")],
                    }).events,
            }),
            item({ id: "made" }),
            item({ id: "b" }),
            item({
                id: "s",
                history: new HistoryBuilder()
                    .method("e1", 5)
                    .milestone("m1", "ms1", "e1", [{ createdItems: [at("a")] }])
                    .events,
            }),
        ];
        const p = plan({
            sourceItems,
            destItems: [item({ id: "made" })],
            itemIds: ["a", "made"],
        });
        const moved = p.result.create.find((i) => i.id === "a")!;
        const [, milestoneEvent, approval] = moved.history;
        expect(milestoneEvent).toMatchObject({
            actions: [
                { createdItems: [{ store: ACTOR_B, itemId: "new1" }] },
                // b stays where it was.
                { adjustedEvent: { ...at("b"), eventId: "x" } },
            ],
        });
        expect(approval).toMatchObject({
            result: { createdItems: [{ store: ACTOR_B, itemId: "new1" }] },
        });
        // An item staying behind that created a moved one points at it too.
        expect(p.result.updateSource.map((i) => i.id)).toEqual(["s"]);
        expect(p.result.updateSource[0]!.history[1]).toMatchObject({
            actions: [{ createdItems: [{ store: ACTOR_B, itemId: "a" }] }],
        });
    });

    it("leaves history alone for a move within one store", () => {
        const history = new HistoryBuilder()
            .method("e1", 5)
            .milestone("m1", "ms1", "e1", [
                { createdItems: [{ store: ACTOR_A, itemId: "b" }] },
            ]).events;
        const p = plan({
            dest: ACTOR_A,
            sourceItems: [item({ id: "a", history }), item({ id: "b" })],
            destItems: [item({ id: "a", history }), item({ id: "b" })],
            itemIds: ["a", "b"],
        });
        expect(p.result.create[0]!.history).toEqual(history);
        expect(p.result.updateSource).toEqual([]);
    });

    it("out of the world, what stays in the world still resolves", () => {
        // a (moving to an actor) requires b and d adjusts b; b stays in the world.
        const p = plan({ source: WORLD, dest: ACTOR_B, itemIds: ["a", "d"] });
        expect(p.entries.map((e) => [e.sourceId, e.why])).toEqual([
            ["a", "SELECTED"],
            ["d", "SELECTED"],
            // c (in the world) requires a, which leaves it.
            ["c", "INCOMING"],
        ]);
        expect(p.references.filter((r) => r.direction === "OUTGOING")).toEqual(
            [],
        );
        expect(p.result.remove).toEqual(["a", "d", "c"]);

        // A world item that moves along doesn't resolve from the world any more.
        const moving = plan({
            source: WORLD,
            dest: ACTOR_B,
            sourceItems: [
                item({ id: "x", requirements: [needs("y")] }),
                item({ id: "y", requirements: [needs("x")] }),
            ],
            itemIds: ["x"],
        });
        expect(
            moving.references.map((r) => [r.key, r.direction, r.choice]),
        ).toEqual([
            ["x:req:req-y", "OUTGOING", "INCLUDE"],
            ["y:req:req-x", "INCOMING", "INCLUDE"],
        ]);
    });

    it("keys each reference site uniquely (copied methods, repeated action ids)", () => {
        // Copies of one method: the same requirement id in each.
        const method = (id: string) =>
            skillMethod({ id, requirements: [needs("b")] });
        const adjust = {
            id: "adj",
            kind: "ADJUST_PROGRESS" as const,
            ref: { kind: "ITEM" as const, id: "b" },
            delta: 1,
        };
        const sourceItems = [
            item({
                id: "a",
                methods: [method("m1"), method("m2")],
                milestones: [
                    milestone({ id: "ms1", actions: [adjust] }),
                    milestone({ id: "ms2", actions: [adjust] }),
                ],
            }),
            item({ id: "b" }),
        ];
        const keys = plan({ sourceItems }).references.map((r) => r.key);
        expect(keys).toEqual([
            "a:method:m1:req:req-b",
            "a:method:m2:req:req-b",
            "a:action:ms1:adj",
            "a:action:ms2:adj",
        ]);

        // A choice applies to its own site only.
        const removed = plan(
            { sourceItems },
            { references: { "a:method:m2:req:req-b": "REMOVE" } },
        );
        const moved = removed.result.create.find((i) => i.id === "a")!;
        expect(moved.methods.map((m) => m.requirements.length)).toEqual([1, 0]);
    });

    it("points history in the destination and the world at moved items", () => {
        const at = (itemId: string) => ({ store: ACTOR_A, itemId });
        const created = (itemId: string) =>
            new HistoryBuilder().method("e1", 5).milestone("m1", "ms1", "e1", [
                {
                    actionId: "adj",
                    kind: "ADJUST_PROGRESS",
                    adjustedEvent: { ...at(itemId), eventId: "x" },
                },
            ]).events;
        const p = plan({
            sourceItems: [item({ id: "a" })],
            destItems: [
                item({ id: "a" }),
                item({ id: "dest", history: created("a") }),
                item({ id: "other", history: created("zzz") }),
            ],
            worldItems: [item({ id: "w", history: created("a") })],
            itemIds: ["a"],
        });
        // a collides in the destination: it's "new1" there.
        expect(p.entries[0]!.destId).toBe("new1");
        const pointsAt = { store: ACTOR_B, itemId: "new1", eventId: "x" };
        expect(p.result.updateDest.map((i) => i.id)).toEqual(["dest"]);
        expect(p.result.updateDest[0]!.history[1]).toMatchObject({
            actions: [{ adjustedEvent: pointsAt }],
        });
        expect(p.result.updateWorld.map((i) => i.id)).toEqual(["w"]);
        expect(p.result.updateWorld[0]!.history[1]).toMatchObject({
            actions: [{ adjustedEvent: pointsAt }],
        });

        // A copy moves nothing; the world is the source or destination's own list.
        expect(
            plan({
                mode: "COPY",
                sourceItems: [item({ id: "a" })],
                worldItems: [item({ id: "w", history: created("a") })],
            }).result.updateWorld,
        ).toEqual([]);
    });

    it("points the actions named as causes at moved items", () => {
        const cause = (itemId: string) => ({
            store: ACTOR_A,
            itemId,
            milestoneEventId: "m1",
            actionId: "act",
        });
        const adjusted = (itemId: string) => {
            const history = new HistoryBuilder().adjust("adj", 1).events;
            return history.map((event) =>
                event.kind === "ADJUST"
                    ? { ...event, cause: cause(itemId) }
                    : event,
            );
        };
        const p = plan({
            sourceItems: [
                item({ id: "maker" }),
                item({ id: "made", createdBy: cause("maker") }),
            ],
            destItems: [item({ id: "target", history: adjusted("maker") })],
            itemIds: ["maker"],
        });
        const moved = { ...cause("maker"), store: ACTOR_B };
        // The item it added stays behind; the item it adjusted is in the destination.
        expect(p.result.updateSource).toMatchObject([
            { id: "made", createdBy: moved },
        ]);
        expect(p.result.updateDest[0]!.history[0]).toMatchObject({
            cause: moved,
        });

        // Moved itself, an added item keeps naming its maker; a copy names none.
        const along = plan({
            sourceItems: [
                item({ id: "maker" }),
                item({ id: "made", createdBy: cause("maker") }),
            ],
            itemIds: ["made", "maker"],
        });
        expect(along.result.create[0]!.createdBy).toEqual(moved);
        const copied = plan({
            mode: "COPY",
            sourceItems: [item({ id: "made", createdBy: cause("maker") })],
            itemIds: ["made"],
        });
        expect(copied.result.create[0]).not.toHaveProperty("createdBy");
    });

    it("points a held adjustment at where its target went", () => {
        const held = (itemId: string) =>
            new HistoryBuilder().method("e1", 5).milestone("m1", "ms1", "e1", [
                {
                    actionId: "adj",
                    kind: "ADJUST_PROGRESS",
                    status: "PENDING_APPROVAL",
                    held: {
                        action: {
                            id: "adj",
                            kind: "ADJUST_PROGRESS",
                            ref: { kind: "ITEM", id: itemId },
                            delta: 1,
                        },
                        triggeringActorUuid: "Actor.a",
                        recipientUuids: [],
                        target: { store: ACTOR_A, itemId },
                    },
                },
            ]).events;
        const p = plan({
            sourceItems: [
                item({ id: "a", history: held("b") }),
                item({ id: "b" }),
                item({ id: "s", history: held("a") }),
            ],
            destItems: [item({ id: "b" })],
            itemIds: ["a", "b"],
        });
        const heldIn = (it: TrackedItemData) =>
            it.history[1]?.kind === "MILESTONE"
                ? it.history[1].actions[0]!.held
                : undefined;
        // b collides in the destination: it's "new1" there.
        expect(heldIn(p.result.create[0]!)?.target).toEqual({
            store: ACTOR_B,
            itemId: "new1",
        });
        // Staying behind, one holding an adjustment of a moved item follows it.
        expect(heldIn(p.result.updateSource[0]!)?.target).toEqual({
            store: ACTOR_B,
            itemId: "a",
        });
    });
});

describe("storesNamedBy", () => {
    it("lists the other stores an item's history names, once each", () => {
        const C = { kind: "ACTOR", actorUuid: "Actor.c" } as const;
        const D = { kind: "ACTOR", actorUuid: "Actor.d" } as const;
        const E = { kind: "ACTOR", actorUuid: "Actor.e" } as const;
        const history = new HistoryBuilder()
            .method("e1", 5)
            .milestone("m1", "ms1", "e1", [
                { createdItems: [{ store: C, itemId: "x" }] },
                {
                    actionId: "adj",
                    adjustedEvent: { store: WORLD, itemId: "w", eventId: "y" },
                },
            ])
            .approval("ap", "m1", "add", true, {
                createdItems: [{ store: C, itemId: "z" }],
            })
            .adjust("e2", 1).events;
        const withCause = history.map((event) =>
            event.kind === "ADJUST"
                ? {
                      ...event,
                      cause: {
                          store: D,
                          itemId: "d",
                          milestoneEventId: "m",
                          actionId: "a",
                      },
                  }
                : event,
        );
        const items = [
            item({
                id: "a",
                history: withCause,
                createdBy: {
                    store: E,
                    itemId: "e",
                    milestoneEventId: "m",
                    actionId: "a",
                },
            }),
            item({ id: "b" }),
        ];
        expect(storesNamedBy(items, [ACTOR_A, ACTOR_B, WORLD])).toEqual([
            E,
            C,
            D,
        ]);
        expect(storesNamedBy(items, [C, D, E, WORLD])).toEqual([]);
    });
});
