import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vite-plus/test";
import {
    sampleWorldItem,
    upgradeSampleItem,
    type Item,
} from "../../foundry/items";

const LEVELS = { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 };
const IMG = "icons/sample.webp";
const look = { type: "feat", img: IMG, effectName: "Inspired" };

type FakeItem = Item & { update: ReturnType<typeof vi.fn> };

/** Enough of a world item: as the effect sample makes it, unless overridden. */
function worldItem({
    name = "Downtime sample: Inspired",
    type = "feat",
    img = IMG,
    effect = "Inspired",
    ownership = {},
    flags = {},
}: {
    name?: string;
    type?: string;
    img?: string;
    effect?: string;
    ownership?: Record<string, number>;
    flags?: Record<string, Record<string, unknown>>;
}): FakeItem {
    const item = {
        uuid: `Item.${name}`,
        name,
        type,
        img,
        ownership,
        flags,
        effects: { contents: [{ name: effect }] },
        update: vi.fn(async () => item),
    };
    return item as unknown as FakeItem;
}

describe("sample world items", () => {
    let items: FakeItem[] = [];
    beforeEach(() => {
        vi.stubGlobal("game", {
            items: {
                find: (test: (item: FakeItem) => boolean) => items.find(test),
                getName: (name: string) =>
                    items.find((item) => item.name === name),
            },
        });
        vi.stubGlobal("CONST", { DOCUMENT_OWNERSHIP_LEVELS: LEVELS });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("finds the one marked as the sample, else one named so that looks as the module made it", () => {
        const marked = worldItem({
            name: "Renamed",
            flags: { "downtime-dnd5e": { sample: "effectSource" } },
        });
        const older = worldItem({});
        items = [older, marked];
        expect(
            sampleWorldItem("effectSource", "Downtime sample: Inspired", look),
        ).toBe(marked);
        items = [older];
        expect(
            sampleWorldItem("effectSource", "Downtime sample: Inspired", look),
        ).toBe(older);
        // Only named so: someone else's.
        for (const theirs of [
            worldItem({ type: "loot" }),
            worldItem({ img: "icons/theirs.webp" }),
            worldItem({ effect: "Blessed" }),
        ]) {
            items = [theirs];
            expect(
                sampleWorldItem(
                    "effectSource",
                    "Downtime sample: Inspired",
                    look,
                ),
            ).toBeNull();
        }
    });

    it("marks an older one and raises its default ownership", async () => {
        const older = worldItem({});
        await upgradeSampleItem(older, "effectSource", "OBSERVER");
        expect(older.update).toHaveBeenCalledWith({
            "flags.downtime-dnd5e.sample": "effectSource",
            "ownership.default": LEVELS.OBSERVER,
        });

        // Already as samples are made now (or shown more widely): left alone.
        const current = worldItem({
            ownership: { default: LEVELS.OWNER },
            flags: { "downtime-dnd5e": { sample: "effectSource" } },
        });
        await upgradeSampleItem(current, "effectSource", "OBSERVER");
        expect(current.update).not.toHaveBeenCalled();
    });
});
