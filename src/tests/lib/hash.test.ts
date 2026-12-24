import { describe, expect, it } from "vite-plus/test";
import { hashChars } from "../../lib/hash";

describe("hashChars", () => {
    it("gives the requested number of letters and digits, the same each time", () => {
        expect(hashChars("user-a:cmd1", 10)).toMatch(/^[a-z0-9]{10}$/);
        expect(hashChars("user-a:cmd1", 20)).toMatch(/^[a-z0-9]{20}$/);
        expect(hashChars("user-a:cmd1", 10)).toBe(hashChars("user-a:cmd1", 10));
    });

    it("differs for different text", () => {
        const hashes = new Set(
            Array.from({ length: 200 }, (_, i) => hashChars(`text${i}`, 10)),
        );
        expect(hashes.size).toBe(200);
    });
});
