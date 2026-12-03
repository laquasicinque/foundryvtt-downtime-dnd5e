import { describe, expect, it } from "vite-plus/test";
import { t } from "../../helpers/i18n";
import {
    decodeActorCollection,
    decodeTrackedItems,
    diffTrackedItem,
    encodeTrackedItem,
    orderTrackedItems,
} from "../../../model/storage/storage";
import { parseTrackedItem } from "../../../model/storage/normalize/item";
import { counterIds, item, skillMethod } from "../../helpers/fixtures";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";

describe("encodeTrackedItem / decode", () => {
    it("stores history keyed by event id and round-trips through decode", () => {
        const history = new HistoryBuilder()
            .method("e1", 1)
            .method("e2", 2).events;
        const original = item({ history });
        const stored = encodeTrackedItem(original);
        expect(Object.keys(stored.history)).toEqual(["e1", "e2"]);

        const decoded = decodeActorCollection(
            {
                schemaVersion: 3,
                items: { item1: stored },
                order: ["item1"],
                categories: [],
            },
            counterIds(),
            t,
        );
        expect(decoded.items).toEqual([original]);
        expect(decoded.broken).toEqual([]);
    });

    it("never throws on garbage", () => {
        expect(decodeActorCollection(undefined, counterIds(), t).items).toEqual(
            [],
        );
        expect(
            decodeActorCollection({ items: "x", order: 3 }, counterIds(), t)
                .items,
        ).toEqual([]);
    });

    it("reports unrecoverable items as broken, keeping the rest", () => {
        const decoded = decodeActorCollection(
            {
                items: {
                    good: encodeTrackedItem(item({ id: "good" })),
                    bad: "junk",
                },
            },
            counterIds(),
            t,
        );
        expect(decoded.items.map((i) => i.id)).toEqual(["good"]);
        expect(decoded.broken.map((b) => b.key)).toEqual(["bad"]);
    });

    it("treats the storage key as the item id", () => {
        const decoded = decodeActorCollection(
            { items: { key1: encodeTrackedItem(item({ id: "other" })) } },
            counterIds(),
            t,
        );
        expect(decoded.items[0]!.id).toBe("key1");
    });

    it("decodes categories, dropping duplicates", () => {
        const decoded = decodeActorCollection(
            {
                categories: [
                    { id: "c1", name: "A", description: "" },
                    { id: "c1", name: "B" },
                    "junk",
                ],
            },
            counterIds(),
            t,
        );
        expect(decoded.categories).toEqual([
            { id: "c1", name: "A", description: "" },
        ]);
    });
});

describe("orderTrackedItems", () => {
    it("uses the stored order, appending unknown items by name", () => {
        const items = [
            item({ id: "c", name: "Charlie" }),
            item({ id: "a", name: "Alpha" }),
            item({ id: "b", name: "Bravo" }),
        ];
        expect(
            orderTrackedItems(items, ["b", "missing"]).map((i) => i.id),
        ).toEqual(["b", "a", "c"]);
    });
});

describe("diffTrackedItem", () => {
    it("writes only appended events", () => {
        const builder = new HistoryBuilder().method("e1", 1);
        const before = item({ history: [...builder.events] });
        builder.method("e2", 1);
        const after = item({ history: builder.events });
        expect(diffTrackedItem(before, after)).toEqual([
            { kind: "set", path: ["history", "e2"], value: after.history[1] },
        ]);
    });

    it("rewrites events whose dismissed/note changed", () => {
        const history = new HistoryBuilder().method("e1", 1).events;
        const before = item({ history });
        const after = item({ history: [{ ...history[0]!, dismissed: true }] });
        expect(diffTrackedItem(before, after).map((op) => op.path)).toEqual([
            ["history", "e1"],
        ]);
    });

    it("writes changed config fields individually", () => {
        const before = item();
        const after = item({
            name: "Renamed",
            progress: { target: 20, min: 0, max: 20 },
        });
        expect(diffTrackedItem(before, after).map((op) => op.path)).toEqual([
            ["name"],
            ["progress"],
        ]);
    });

    it("writes the whole item when it is new", () => {
        const created = item();
        expect(diffTrackedItem(null, created)).toEqual([
            { kind: "set", path: [], value: encodeTrackedItem(created) },
        ]);
    });

    const read = (overrides: Record<string, unknown>) =>
        parseTrackedItem(
            { ...encodeTrackedItem(item()), ...overrides },
            { randomId: counterIds(), t },
        ).value!;

    it("keeps what was set aside on read when an edit rewrites the list", () => {
        const broken = { id: "m2", kind: "SKILL", name: "Broken" };
        const before = read({ methods: [broken] });
        expect(before.quarantine).toHaveLength(1);
        const ops = diffTrackedItem(before, {
            ...before,
            methods: [skillMethod()],
        });
        expect(ops).toContainEqual({
            kind: "set",
            path: ["quarantine"],
            value: before.quarantine,
        });
    });

    it("keeps an item hidden for an unreadable requirement when requirements are rewritten", () => {
        const before = read({
            requirements: [
                { id: "r1", whenUnmet: "HIDE", test: { kind: "NOPE" } },
            ],
        });
        expect(before.hidden).toBe(true);
        const requirement = {
            id: "r2",
            whenUnmet: "HIDE" as const,
            hint: null,
            test: { kind: "TOOL_PROFICIENCY" as const, tool: "woodcarver" },
        };
        const ops = diffTrackedItem(before, {
            ...before,
            requirements: [requirement],
        });
        expect(ops).toContainEqual({
            kind: "set",
            path: ["hidden"],
            value: true,
        });
        expect(ops.map((op) => op.path[0])).toContain("quarantine");
    });

    it("doesn't write quarantine or hidden for other edits", () => {
        const before = read({
            methods: [{ id: "m2", kind: "SKILL", name: "Broken" }],
        });
        expect(
            diffTrackedItem(before, { ...before, name: "Renamed" }).map(
                (op) => op.path,
            ),
        ).toEqual([["name"]]);
    });

    it("writes every event once history was renumbered on read", () => {
        const history = new HistoryBuilder()
            .method("e1", 1)
            .method("e2", 1).events;
        const stored = encodeTrackedItem(item({ history }));
        const { seq: _seq, ...noSeq } = stored.history.e2!;
        const before = read({ history: { ...stored.history, e2: noSeq } });
        const appended = new HistoryBuilder().method("e3", 1).events[0]!;
        const after = {
            ...before,
            history: [...before.history, { ...appended, seq: 2 }],
        };
        expect(
            diffTrackedItem(before, after).map((op) => op.path.join(".")),
        ).toEqual(["history.e1", "history.e2", "history.e3"]);
        // Read back as written, it's in order and needs no more rewriting.
        const reread = read({ history: encodeTrackedItem(after).history });
        expect(reread.history.map((e) => [e.id, e.seq])).toEqual([
            ["e1", 0],
            ["e2", 1],
            ["e3", 2],
        ]);
        expect(
            diffTrackedItem(reread, { ...reread, name: "x" }).map(
                (op) => op.path,
            ),
        ).toEqual([["name"]]);
    });
});

describe("decodeTrackedItems", () => {
    const stored = (name: string) =>
        encodeTrackedItem(item({ id: "same", name }));

    it("reads the first readable entry for an id; later ones are broken", () => {
        const decoded = decodeTrackedItems(
            [
                ["same", stored("First")],
                ["same", stored("Second")],
            ],
            counterIds(),
            t,
        );
        expect(decoded.items.map((i) => i.name)).toEqual(["First"]);
        expect(decoded.sources.get("same")).toBe(0);
        expect(decoded.broken.map((b) => [b.key, b.index])).toEqual([
            ["same", 1],
        ]);
        expect(decoded.broken[0]!.result.raw).toEqual(stored("Second"));
    });

    it("skips an unreadable entry for a readable one with the same id", () => {
        const decoded = decodeTrackedItems(
            [
                ["same", "junk"],
                ["same", stored("Readable")],
            ],
            counterIds(),
            t,
        );
        expect(decoded.items.map((i) => i.name)).toEqual(["Readable"]);
        expect(decoded.sources.get("same")).toBe(1);
        expect(decoded.broken.map((b) => b.index)).toEqual([0]);
    });
});
