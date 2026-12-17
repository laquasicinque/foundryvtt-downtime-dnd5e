import { describe, expect, it } from "vite-plus/test";
import { isOneOf } from "../../lib/guards";

type Shape =
    | { kind: "A"; a: number }
    | { kind: "B"; b: number }
    | { kind: "C" };

describe("isOneOf", () => {
    it("matches any of the tags", () => {
        const shapes: Shape[] = [
            { kind: "A", a: 1 },
            { kind: "B", b: 2 },
            { kind: "C" },
        ];
        expect(shapes.map((s) => isOneOf(s, "kind", ["A", "B"]))).toEqual([
            true,
            true,
            false,
        ]);
    });

    it("is false for null and undefined", () => {
        expect(isOneOf(null as Shape | null, "kind", ["A"])).toBe(false);
        expect(isOneOf(undefined as Shape | undefined, "kind", ["A"])).toBe(
            false,
        );
    });
});
