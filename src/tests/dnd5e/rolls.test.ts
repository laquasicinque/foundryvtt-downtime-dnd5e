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
        /** dnd5e's postRollConfiguration for a roll with this subject. */
        roll(subject: unknown): RollMessageConfig {
            const message: RollMessageConfig = { create: true };
            for (const fn of listeners.values())
                fn([], { subject }, {}, message);
            return message;
        },
    };
}

const actor = { uuid: "Actor.a", name: "A" } as unknown as Actor;
const other = { uuid: "Actor.b", name: "B" };

describe("captureRollMessage", () => {
    let hooks: ReturnType<typeof fakeHooks>;
    beforeEach(() => {
        hooks = fakeHooks();
        vi.stubGlobal("Hooks", hooks);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("captures the actor's roll, not another actor's made first", async () => {
        let otherMessage: RollMessageConfig | null = null;
        let ownMessage: RollMessageConfig | null = null;
        const { value, message } = await captureRollMessage(actor, async () => {
            otherMessage = hooks.roll(other);
            ownMessage = hooks.roll(actor);
            return "rolled";
        });
        expect(value).toBe("rolled");
        expect(message).toBe(ownMessage);
        expect(ownMessage).toEqual({ create: false });
        expect(otherMessage).toEqual({ create: true });
    });

    it("captures a roll for an activity or item of the actor", async () => {
        const { message } = await captureRollMessage(actor, async () => {
            hooks.roll({ actor: other });
            hooks.roll({ actor });
        });
        expect(message).toEqual({ create: false });
    });

    it("captures only the first matching roll", async () => {
        let second: RollMessageConfig | null = null;
        await captureRollMessage(actor, async () => {
            hooks.roll(actor);
            second = hooks.roll(actor);
        });
        expect(second).toEqual({ create: true });
    });

    it("is null when nothing matched, and stops listening afterwards", async () => {
        const { message } = await captureRollMessage(actor, async () => {
            hooks.roll(undefined);
            hooks.roll(other);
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
});
