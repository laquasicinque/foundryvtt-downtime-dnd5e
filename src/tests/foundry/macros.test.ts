import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vite-plus/test";
import {
    allowsActorItems,
    isTrustedMacro,
    type Macro,
} from "../../foundry/macros";

const OWNER = 3;

interface FakeUser {
    id: string;
    isGM: boolean;
}

const gm: FakeUser = { id: "gm", isGM: true };
const player: FakeUser = { id: "pl", isGM: false };

/** Enough of a Macro: owned by its author, `ownership` and its pack's roles. */
function macro({
    author = gm.id,
    ownership = {},
    pack = null,
    packOwners = [],
    flags = {},
}: {
    author?: string | null;
    ownership?: Record<string, number>;
    pack?: string | null;
    packOwners?: string[];
    flags?: Record<string, Record<string, unknown>>;
}): Macro {
    const level = (user: FakeUser) =>
        pack
            ? packOwners.includes(user.id)
                ? OWNER
                : 0
            : user.id === author
              ? OWNER
              : (ownership[user.id] ?? ownership.default ?? 0);
    return {
        uuid: "Macro.m",
        name: "M",
        pack,
        ownership,
        flags,
        _source: { author },
        testUserPermission: (user: FakeUser, permission: string) =>
            permission === "OWNER" && level(user) >= OWNER,
    } as unknown as Macro;
}

describe("isTrustedMacro", () => {
    beforeEach(() => {
        const users = [gm, player];
        vi.stubGlobal("game", {
            users: {
                contents: users,
                get: (id: string) => users.find((user) => user.id === id),
            },
        });
        vi.stubGlobal("CONST", { DOCUMENT_OWNERSHIP_LEVELS: { OWNER } });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("trusts a macro a GM made and no player owns", () => {
        expect(isTrustedMacro(macro({}))).toBe(true);
        expect(isTrustedMacro(macro({ ownership: { default: 2 } }))).toBe(true);
    });

    it("doesn't trust one a player made or owns", () => {
        expect(isTrustedMacro(macro({ author: player.id }))).toBe(false);
        expect(
            isTrustedMacro(macro({ ownership: { [player.id]: OWNER } })),
        ).toBe(false);
        expect(isTrustedMacro(macro({ ownership: { default: OWNER } }))).toBe(
            false,
        );
    });

    it("doesn't trust one whose author is unknown", () => {
        expect(isTrustedMacro(macro({ author: null }))).toBe(false);
        expect(isTrustedMacro(macro({ author: "gone" }))).toBe(false);
    });

    it("trusts compendium macros only if no player owns the pack", () => {
        expect(
            isTrustedMacro(macro({ pack: "world.macros", author: null })),
        ).toBe(true);
        expect(
            isTrustedMacro(
                macro({ pack: "world.macros", packOwners: [player.id] }),
            ),
        ).toBe(false);
    });

    describe("allowsActorItems", () => {
        const allowed = { "downtime-dnd5e": { allowFromActorItems: true } };

        it("only for a trusted macro with the flag", () => {
            expect(allowsActorItems(macro({ flags: allowed }))).toBe(true);
            expect(allowsActorItems(macro({}))).toBe(false);
            expect(
                allowsActorItems(
                    macro({
                        flags: {
                            "downtime-dnd5e": { allowFromActorItems: "yes" },
                        },
                    }),
                ),
            ).toBe(false);
        });

        it("not when a player made or owns it (and so could have set the flag)", () => {
            expect(
                allowsActorItems(macro({ author: player.id, flags: allowed })),
            ).toBe(false);
            expect(
                allowsActorItems(
                    macro({
                        ownership: { [player.id]: OWNER },
                        flags: allowed,
                    }),
                ),
            ).toBe(false);
        });
    });
});
