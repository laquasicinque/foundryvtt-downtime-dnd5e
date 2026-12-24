import { describe, expect, it } from "vite-plus/test";
import { filterTree, type FolderNode } from "../../../model/storage/folderTree";

type Node = FolderNode<string, string>;

const node = (
    folder: string | null,
    entries: string[],
    children: Node[] = [],
): Node => ({ folder, entries, children });

const downtimes = (tree: Node) =>
    filterTree(
        tree,
        (entry) => entry.startsWith("d"),
        (folder) => folder.startsWith("own"),
    );

describe("filterTree", () => {
    it("keeps downtimes, and the folders that have any", () => {
        const tree = node(
            null,
            ["d1", "j1"],
            [
                node("journals", ["j2"]),
                node("mixed", ["j3", "d2"]),
                node("outer", ["j4"], [node("inner", ["d3"])]),
            ],
        );
        expect(downtimes(tree)).toEqual(
            node(
                null,
                ["d1"],
                [
                    node("mixed", ["d2"]),
                    node("outer", [], [node("inner", ["d3"])]),
                ],
            ),
        );
    });

    it("keeps empty folders of its own, in whatever folder they are", () => {
        const tree = node(
            null,
            [],
            [node("empty", []), node("outer", ["j"], [node("own", [])])],
        );
        expect(downtimes(tree)).toEqual(
            node(null, [], [node("outer", [], [node("own", [])])]),
        );
    });

    it("leaves Foundry's tree as it was", () => {
        const tree = node(null, ["d1", "j1"], [node("a", ["j2"])]);
        const before = structuredClone(tree);
        downtimes(tree);
        expect(tree).toEqual(before);
    });
});
