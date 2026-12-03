import { describe, expect, it } from "vite-plus/test";
import { gm, item } from "../../helpers/fixtures";
import { MemoryBackend } from "../../helpers/MemoryBackend";
import { eventBase, UnitOfWork } from "../../../model/commands/UnitOfWork";
import { CommandError } from "../../../model/commands/CommandError";
import { WORLD_STORE } from "../../../model/storage/stores";
import type { AdjustEventData, StoreRef } from "../../../types/data";

const aliceStore: StoreRef = { kind: "ACTOR", actorUuid: "Actor.alice" };
const loc = { store: WORLD_STORE, itemId: "item1" };

const adjust = (id: string): Omit<AdjustEventData, "seq"> => ({
    ...eventBase(id, 0, gm),
    kind: "ADJUST",
    progress: { requested: 1, applied: 1, before: 0, after: 1 },
});

describe("UnitOfWork", () => {
    it("never appends an event over one with the same id", async () => {
        const backend = new MemoryBackend().seed(WORLD_STORE, [item()]);
        const uow = new UnitOfWork(backend);
        await uow.append(loc, adjust("e1"));
        const again = uow.append(loc, adjust("e1"));
        await expect(again).rejects.toBeInstanceOf(CommandError);
        await expect(again).rejects.toMatchObject({ code: "INVALID" });
        expect((await uow.get(loc)).history).toHaveLength(1);
    });

    it("writes stores marked commitLast after the others", async () => {
        const backend = new MemoryBackend()
            .seed(WORLD_STORE, [item()])
            .seed(aliceStore, [item({ id: "a1" })]);
        const uow = new UnitOfWork(backend);
        const source = await uow.get(loc);
        const target = await uow.get({ store: aliceStore, itemId: "a1" });
        uow.commitLast(WORLD_STORE);
        await uow.put(WORLD_STORE, { ...source, name: "Source" });
        await uow.put(aliceStore, { ...target, name: "Target" });
        expect(uow.committedAny).toBe(false);
        await uow.commit();
        expect(backend.commits.map((c) => c.store)).toEqual([
            aliceStore,
            WORLD_STORE,
        ]);
        expect(uow.committedAny).toBe(true);
    });
});
