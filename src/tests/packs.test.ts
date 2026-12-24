/// <reference types="vite/client" />
/** The compendium shipped with the module (src/packs/downtimes). */
import { describe, expect, it } from "vite-plus/test";
import { needsThisWorld, readEntry } from "../model/storage/compendium";
import { methodProblems } from "../model/authoring/editing";
import { counterIds } from "./helpers/fixtures";
import { t } from "./helpers/i18n";

type Entry = {
    _id: string;
    name: string;
    flags: unknown;
    pages: { _id: string; flags: unknown }[];
};

const entries = Object.values(
    import.meta.glob<Entry>("../packs/downtimes/*.json", {
        eager: true,
        import: "default",
    }),
);
const read = (entry: Entry) =>
    readEntry(
        { id: entry._id, flags: entry.flags, pages: entry.pages },
        { randomId: counterIds("new"), t },
    );

describe("the shipped downtimes", () => {
    it.each(entries.map((entry) => [entry.name, entry] as const))(
        "%s can be added as it is",
        (name, entry) => {
            const saved = read(entry)!;
            expect(saved.item.name).toBe(name);
            expect(saved.category?.name).toBeTruthy();
            expect(
                saved.item.methods.flatMap((m) => methodProblems(m, t)),
            ).toEqual([]);
        },
    );

    it("have ids Foundry accepts, each used once", () => {
        const ids = entries.flatMap((entry) => [
            entry._id,
            ...entry.pages.map((page) => page._id),
        ]);
        expect(ids.filter((id) => !/^[A-Za-z0-9]{16}$/.test(id))).toEqual([]);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it("use nothing that isn't in the compendium", () => {
        const items = entries.map((entry) => read(entry)!.item);
        expect(needsThisWorld(items)).toBe(false);
    });
});
