import { describe, expect, it } from "vite-plus/test";
import { QueueWaitTimeout, SerialQueue } from "../../lib/SerialQueue";

describe("SerialQueue", () => {
    it("runs jobs one at a time, in order, even when one fails", async () => {
        const queue = new SerialQueue();
        const log: string[] = [];
        const job =
            (name: string, ms: number, fail = false) =>
            () =>
                new Promise<string>((resolve, reject) =>
                    setTimeout(() => {
                        log.push(name);
                        if (fail) reject(new Error(name));
                        else resolve(name);
                    }, ms),
                );

        const results = await Promise.allSettled([
            queue.run(job("slow", 20)),
            queue.run(job("fails", 1, true)),
            queue.run(job("fast", 1)),
        ]);
        expect(log).toEqual(["slow", "fails", "fast"]);
        expect(results.map((r) => r.status)).toEqual([
            "fulfilled",
            "rejected",
            "fulfilled",
        ]);
    });

    it("drops a job that can't start within maxWaitMs, and keeps going", async () => {
        const queue = new SerialQueue();
        let release = () => {};
        const blocker = queue.run(
            () => new Promise<void>((resolve) => (release = resolve)),
        );
        let ran = false;
        const late = queue.run(async () => {
            ran = true;
        }, 10);
        await expect(late).rejects.toBeInstanceOf(QueueWaitTimeout);
        release();
        await blocker;
        expect(await queue.run(async () => "next")).toBe("next");
        expect(ran).toBe(false);
    });

    it("runs a job that gets its turn in time", async () => {
        const queue = new SerialQueue();
        const first = queue.run(
            () => new Promise<string>((resolve) => setTimeout(resolve, 5)),
        );
        expect(await queue.run(async () => "second", 1_000)).toBe("second");
        await first;
    });

    it("fails a job that waits on its own queue instead of hanging", async () => {
        const queue = new SerialQueue();
        const outer = queue.run(async () => {
            try {
                await queue.run(async () => "inner", 10);
                return "inner ran";
            } catch (error) {
                return error instanceof QueueWaitTimeout ? "dropped" : "other";
            }
        });
        expect(await outer).toBe("dropped");
    });
});
