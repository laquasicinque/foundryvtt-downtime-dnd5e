import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vite-plus/test";
import { captureRollMessage } from "../../dnd5e/rolls";
import type { Actor } from "../../foundry/actors";
import type { RollMessageConfig } from "../../types/rolls";

type Listener = (...args: unknown[]) => unknown;

/** Just enough of Foundry's `Hooks` for one hook. */
function fakeHooks() {
    const listeners = new Map<number, Listener>();
    let nextId = 1;
    return {
        listeners,
        on: (_hook: string, fn: Listener) => {
            listeners.set(nextId, fn);
            return nextId++;
        },
        off: (_hook: string, id: number) => listeners.delete(id),
        /** dnd5e's postRollConfiguration for a roll with this config. */
        roll(
            config: { subject?: unknown; downtimeDnd5eRoll?: unknown },
            rolls: unknown[] = [],
            message: RollMessageConfig = { create: true },
        ): RollMessageConfig {
            for (const fn of listeners.values()) fn(rolls, config, {}, message);
            return message;
        },
    };
}

/** What dnd5e's toMessage prepares when told not to post. */
const prepared = { content: "", rolls: ["{}"] };

const actor = { uuid: "Actor.a", name: "A" } as unknown as Actor;
const other = { uuid: "Actor.b", name: "B" };

describe("captureRollMessage", () => {
    let hooks: ReturnType<typeof fakeHooks>;
    let posted: unknown[];
    beforeEach(() => {
        hooks = fakeHooks();
        posted = [];
        let id = 0;
        vi.stubGlobal("Hooks", hooks);
        vi.stubGlobal("foundry", { utils: { randomID: () => `id${++id}` } });
        vi.stubGlobal("ChatMessage", {
            create: async (data: unknown) => posted.push(data),
        });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("captures only the roll carrying its marker", async () => {
        let unmarked: RollMessageConfig | null = null;
        let otherActor: RollMessageConfig | null = null;
        let own: RollMessageConfig | null = null;
        const { value, message } = await captureRollMessage(
            actor,
            async (marker) => {
                // The same actor's roll from the sheet, made first.
                unmarked = hooks.roll({ subject: actor });
                otherActor = hooks.roll({ subject: other });
                own = hooks.roll({ subject: actor, ...marker });
                return "rolled";
            },
        );
        expect(value).toBe("rolled");
        expect(message).toBe(own);
        expect(own).toEqual({ create: false });
        expect(unmarked).toEqual({ create: true });
        expect(otherActor).toEqual({ create: true });
    });

    it("ignores another capture's marker", async () => {
        let first: RollMessageConfig | null = null;
        const outer = await captureRollMessage(actor, async (outerMarker) => {
            const inner = await captureRollMessage(actor, async () => {
                first = hooks.roll({ subject: actor, ...outerMarker });
            });
            expect(inner.message).toBeNull();
        });
        expect(outer.message).toBe(first);
    });

    it("captures only the first marked roll", async () => {
        let second: RollMessageConfig | null = null;
        await captureRollMessage(actor, async (marker) => {
            hooks.roll({ subject: actor, ...marker });
            second = hooks.roll({ subject: actor, ...marker });
        });
        expect(second).toEqual({ create: true });
    });

    it("is null when nothing matched, and stops listening afterwards", async () => {
        const { message } = await captureRollMessage(actor, async () => {
            hooks.roll({});
            hooks.roll({ subject: actor });
        });
        expect(message).toBeNull();
        expect(hooks.listeners.size).toBe(0);
        await expect(
            captureRollMessage(actor, async () => {
                throw new Error("cancelled");
            }),
        ).rejects.toThrow("cancelled");
        expect(hooks.listeners.size).toBe(0);
    });

    describe("falling back to the roll returned", () => {
        const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

        it("captures the actor's roll that was returned; the others post after all", async () => {
            const ownRoll = { formula: "1d20" };
            let sheetRoll: RollMessageConfig | null = null;
            let otherActor: RollMessageConfig | null = null;
            let own: RollMessageConfig | null = null;
            const { message } = await captureRollMessage(
                actor,
                async () => {
                    sheetRoll = hooks.roll({ subject: actor }, [{}]);
                    otherActor = hooks.roll({ subject: { actor: other } });
                    own = hooks.roll({ subject: { actor } }, [ownRoll]);
                    return { roll: ownRoll };
                },
                (value) => value.roll,
            );
            expect(message).toBe(own);
            expect(own).toEqual({ create: false });
            expect(otherActor).toEqual({ create: true });
            // Held back while the roll ran, released once it wasn't the one.
            expect(sheetRoll).toEqual({ create: true });
            await flush();
            expect(posted).toEqual([]);
        });

        it("posts a released roll's message itself if dnd5e already prepared it", async () => {
            const { message } = await captureRollMessage(
                actor,
                async () => {
                    const held = hooks.roll({ subject: actor }, [{}]);
                    // dnd5e's buildPost read `create: false` and prepared the data.
                    held.data = prepared;
                    return null;
                },
                () => null,
            );
            expect(message).toBeNull();
            await flush();
            expect(posted).toEqual([prepared]);
        });

        it("leaves another capture's roll to it", async () => {
            let marked: RollMessageConfig | null = null;
            const inner = await captureRollMessage(
                actor,
                async () => {
                    const strict = await captureRollMessage(
                        actor,
                        async (marker) => {
                            marked = hooks.roll({ subject: actor, ...marker });
                        },
                    );
                    expect(strict.message).toBe(marked);
                    return null;
                },
                () => null,
            );
            expect(inner.message).toBeNull();
            expect(marked).toEqual({ create: false });
            await flush();
            expect(posted).toEqual([]);
        });

        it("leaves rolls that weren't going to post alone", async () => {
            const quiet = await captureRollMessage(
                actor,
                async () => {
                    const message = hooks.roll({ subject: actor }, [], {
                        create: false,
                        data: prepared,
                    });
                    return message;
                },
                () => null,
            );
            expect(quiet.value).toEqual({ create: false, data: prepared });
            await flush();
            expect(posted).toEqual([]);
        });

        it("prefers the marked roll, and releases what it held on a throw", async () => {
            let held: RollMessageConfig | null = null;
            await expect(
                captureRollMessage(
                    actor,
                    async () => {
                        held = hooks.roll({ subject: actor });
                        throw new Error("cancelled");
                    },
                    () => null,
                ),
            ).rejects.toThrow("cancelled");
            expect(held).toEqual({ create: true });

            let own: RollMessageConfig | null = null;
            const { message } = await captureRollMessage(
                actor,
                async (marker) => {
                    own = hooks.roll({ subject: actor, ...marker });
                    return { roll: {} };
                },
                (value) => value.roll,
            );
            expect(message).toBe(own);
        });
    });
});
