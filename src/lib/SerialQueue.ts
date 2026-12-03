/**
 * Serialises async jobs: each job starts after the previous one settles.
 *
 * The GM runs every command through one queue rather than one per store.
 * Commands can touch several stores (ADJUST_PROGRESS into another item,
 * transfers), and a single queue rules out lock-ordering deadlocks.
 * Downtime write volume is far too low for this to be a bottleneck.
 *
 * A job must never wait on another job of the same queue (it would wait
 * forever). `maxWaitMs` bounds how long a job may wait for its turn: past it,
 * the job is dropped without running and `run` rejects with
 * `QueueWaitTimeout`.
 */
export class SerialQueue {
    #tail: Promise<void> = Promise.resolve();

    run<T>(job: () => Promise<T>, maxWaitMs?: number): Promise<T> {
        const previous = this.#tail;
        const turn = { dropped: false };
        const result = (async () => {
            await previous;
            if (turn.dropped) throw new QueueWaitTimeout();
            return job();
        })();
        this.#tail = settled(result);
        return maxWaitMs === undefined
            ? result
            : withWaitLimit(previous, result, maxWaitMs, turn);
    }
}

/** A job waited longer than its `maxWaitMs` for its turn and never ran. */
export class QueueWaitTimeout extends Error {
    constructor() {
        super("The job waited too long for its turn and was dropped");
        this.name = "QueueWaitTimeout";
    }
}

/** `result`, unless `previous` takes longer than `ms` to settle: then the job is dropped. */
async function withWaitLimit<T>(
    previous: Promise<void>,
    result: Promise<T>,
    ms: number,
    turn: { dropped: boolean },
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), ms);
    });
    const onTime = (async () => {
        await previous;
        return false;
    })();
    const tooLate = await Promise.race([onTime, late]);
    clearTimeout(timer);
    if (tooLate) {
        turn.dropped = true;
        throw new QueueWaitTimeout();
    }
    return result;
}

/** Resolves once `promise` settles, whether it succeeds or fails (keeps the queue going). */
async function settled(promise: Promise<unknown>): Promise<void> {
    try {
        await promise;
    } catch {
        // The job's caller handles its error.
    }
}
