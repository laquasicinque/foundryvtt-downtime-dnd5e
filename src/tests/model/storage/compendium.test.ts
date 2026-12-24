import { describe, expect, it } from "vite-plus/test";
import {
    buildEntry,
    isSavedDowntime,
    linkedItems,
    needsThisWorld,
    planPages,
    readEntry,
    savedId,
    savedSummary,
    withNewIds,
    type EntryData,
    type EntryOptions,
    type EntrySource,
} from "../../../model/storage/compendium";
import type { TrackedItemData } from "../../../types/data";
import {
    counterIds,
    item,
    milestone,
    skillMethod,
} from "../../helpers/fixtures";
import { HistoryBuilder } from "../../helpers/HistoryBuilder";
import { t } from "../../helpers/i18n";

const options: EntryOptions = {
    category: null,
    descriptionTitle: "Description",
    sheetClass: "downtime-dnd5e.DowntimeSheet",
    escapeHTML: (text) => text.replaceAll("<", "&lt;"),
};

const build = (data: TrackedItemData, more: Partial<EntryOptions> = {}) =>
    buildEntry(data, { ...options, ...more });

/** As Foundry gives it back: through JSON. */
const source = (entry: EntryData): EntrySource => {
    const { _id, flags, pages } = JSON.parse(
        JSON.stringify(entry),
    ) as EntryData;
    return { id: _id, flags, pages };
};

const read = (entry: EntrySource) =>
    readEntry(entry, { randomId: counterIds("new"), t });

const requires = (id: string): Partial<TrackedItemData> => ({
    requirements: [
        {
            id: `needs-${id}`,
            test: {
                kind: "PROGRESS",
                ref: { kind: "ITEM", id },
                op: "gte",
                value: 5,
            },
            whenUnmet: "DISABLE",
            hint: null,
        },
    ],
});

const full = () =>
    item({
        description: "<p>Hammer away.</p>",
        methods: [
            skillMethod({ id: "m1", description: "Hit < anvil" }),
            skillMethod({ id: "m2", name: " " }),
        ],
        milestones: [milestone()],
    });

describe("a downtime as a journal entry", () => {
    it("reads as a plain journal: name, description, a page per method", () => {
        const entry = build(full());
        expect(entry._id).toBe("item1");
        expect(entry.name).toBe("Train Smith's Tools");
        expect(entry.flags.core).toEqual({ sheetClass: options.sheetClass });
        expect(
            entry.pages.map((p) => [p.name, p.type, p.text.content]),
        ).toEqual([
            ["Description", "text", "<p>Hammer away.</p>"],
            ["Practice", "text", "<p>Hit &lt; anvil</p>"],
            // A page must have a name.
            ["2", "text", ""],
        ]);
    });

    it("comes back as it was, with its category", () => {
        const category = { name: "Crafting", description: "Making things" };
        const saved = read(source(build(full(), { category })));
        expect(saved).toEqual({ item: full(), category });
    });

    it("leaves out history, the category's id and where the item came from", () => {
        const data = item({
            ...full(),
            categoryId: "cat1",
            history: new HistoryBuilder().method("e1", 1).events,
            source: { uuid: "Compendium.a.b.JournalEntry.c", modifiedTime: 1 },
        });
        expect(JSON.stringify(build(data))).not.toMatch(
            /history|cat1|Compendium/,
        );
        expect(read(source(build(data)))?.item).toEqual(full());
    });

    it("reads the data, not the text people may have changed", () => {
        const entry = build(full());
        entry.name = "Renamed";
        entry.pages[1]!.name = "Renamed";
        entry.pages.reverse();
        expect(read(source(entry))?.item).toEqual(full());
    });

    it("refuses an entry it can't read whole", () => {
        const change = (fn: (entry: EntryData) => void) => {
            const entry = build(full());
            fn(entry);
            return read(source(entry));
        };
        const stored = (entry: EntryData) =>
            entry.flags["downtime-dnd5e"]!.compendiumItem as Record<
                string,
                unknown
            >;
        expect(change(() => {})).not.toBeNull();
        expect(change((e) => (e.flags = {}))).toBeNull();
        expect(change((e) => e.pages.pop())).toBeNull();
        expect(change((e) => (stored(e).item = "?"))).toBeNull();
        expect(change((e) => (stored(e).methodIds = null))).toBeNull();
        expect(
            change((e) => {
                e.pages[1]!.flags["downtime-dnd5e"]!.compendiumMethod = {
                    id: "m1",
                    kind: "NONSENSE",
                };
            }),
        ).toBeNull();
    });

    it("tells saved downtimes from other journal entries", () => {
        expect(isSavedDowntime(build(item()).flags)).toBe(true);
        expect(isSavedDowntime({ core: {} })).toBe(false);
        expect(isSavedDowntime(undefined)).toBe(false);
    });
});

describe("changing a downtime kept in the journal", () => {
    const pagesOf = (entry: EntryData) =>
        entry.pages.map((page, i) => ({ id: `p${i}`, flags: page.flags }));

    it("keeps each method's page, wherever the method moves", () => {
        const before = full();
        const [m1, m2] = before.methods;
        const next = build({
            ...before,
            methods: [m2!, skillMethod({ id: "m3" })],
        });
        const plan = planPages(pagesOf(build(before)), next.pages);
        expect(m1!.id).toBe("m1");
        expect(plan.update.map(({ id, page }) => [id, page.sort])).toEqual([
            ["p0", 100],
            ["p2", 200],
        ]);
        expect(plan.create).toEqual([next.pages[2]]);
        expect(plan.remove).toEqual(["p1"]);
    });

    it("leaves pages someone added", () => {
        const pages = [...pagesOf(build(full())), { id: "own", flags: {} }];
        const plan = planPages(pages, build(full()).pages);
        expect(plan.create).toEqual([]);
        expect(plan.remove).toEqual([]);
        expect(plan.update.map(({ id }) => id)).toEqual(["p0", "p1", "p2"]);
    });
});

describe("what lists show", () => {
    it("is nothing for an entry whose indexed fields are all missing", () => {
        const compendiumItem = {
            id: undefined,
            item: { img: undefined },
            category: { name: undefined },
        };
        const flags = { "downtime-dnd5e": { compendiumItem } };
        expect(savedSummary(flags)).toBeNull();
    });

    it("is the picture and category, and nothing for other entries", () => {
        const category = { name: "Crafting", description: "" };
        const entry = build(item({ img: "a.webp" }), { category });
        expect(savedSummary(entry.flags)).toEqual({
            img: "a.webp",
            category: "Crafting",
        });
        expect(savedSummary(build(item()).flags)?.category).toBe("");
        expect(savedSummary({})).toBeNull();
    });
});

describe("linked downtimes", () => {
    it("keep their ids when their entries get other ones", () => {
        const copy = { ...source(build(full())), id: "otherEntry" };
        expect(savedId(copy)).toBe("item1");
        expect(read(copy)?.item.id).toBe("item1");
        expect(savedId({ id: "x", flags: {} })).toBeNull();
    });

    it("get an id each, even copies of the same one", () => {
        const twin = item({ id: "b" });
        const copies = withNewIds(
            [item({ id: "a", ...requires("b") }), twin, twin],
            counterIds("n"),
        );
        expect(copies.map((i) => i.id)).toEqual(["n1", "n2", "n3"]);
        expect(copies[0]!.requirements[0]!.test).toMatchObject({
            ref: { id: "n2" },
        });
    });

    const a = item({ id: "a", ...requires("b") });
    const b = item({ id: "b", ...requires("c") });
    const c = item({ id: "c", ...requires("a") });
    const d = item({ id: "d" });

    it("finds those referred to, through each other, once", () => {
        expect(linkedItems(a, [a, b, c, d]).map((i) => i.id)).toEqual([
            "b",
            "c",
        ]);
        expect(linkedItems(d, [a, b, c, d])).toEqual([]);
    });

    it("keeps references among items given new ids", () => {
        const copies = withNewIds([a, b], counterIds("n"));
        expect(copies.map((i) => i.id)).toEqual(["n1", "n2"]);
        expect(copies[0]!.requirements[0]!.test).toMatchObject({
            ref: { kind: "ITEM", id: "n2" },
        });
        // Not copied, so left as it was.
        expect(copies[1]!.requirements[0]!.test).toMatchObject({
            ref: { kind: "ITEM", id: "c" },
        });
    });
});

describe("what only this world has", () => {
    const grants = (sourceUuid: string) =>
        item({
            milestones: [
                milestone({
                    actions: [
                        {
                            id: "g",
                            kind: "GRANT_ITEM",
                            sourceUuid,
                            quantity: 1,
                            recipient: { type: "TRIGGERING_ACTOR" },
                        },
                    ],
                }),
            ],
        });

    it("is a document outside a compendium, or a downtime left out", () => {
        expect(needsThisWorld([full()])).toBe(false);
        expect(needsThisWorld([grants("Item.x")])).toBe(true);
        expect(needsThisWorld([grants("Compendium.p.q.Item.x")])).toBe(false);
        const linked = item({ id: "a", ...requires("b") });
        expect(needsThisWorld([linked])).toBe(true);
        expect(needsThisWorld([linked, item({ id: "b" })])).toBe(false);
    });
});
