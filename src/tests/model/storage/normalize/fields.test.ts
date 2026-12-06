import { describe, expect, it } from "vite-plus/test";
import { isStorageKey } from "../../../../model/storage/normalize/fields";

describe("isStorageKey", () => {
    it("accepts Foundry-style and simple ids", () => {
        expect(isStorageKey("abcDEF0123456789")).toBe(true);
        expect(isStorageKey("item_1-a")).toBe(true);
    });

    it("rejects ids that would change the update path", () => {
        for (const id of ["", "a.b", "-=item", "==item", "a b", "x".repeat(65)])
            expect(isStorageKey(id)).toBe(false);
    });

    it("rejects keys Foundry skips when writing", () => {
        for (const id of ["__proto__", "constructor", "prototype"])
            expect(isStorageKey(id)).toBe(false);
    });
});
