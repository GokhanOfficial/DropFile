'use strict';

/**
 * In-process async mutex per key. Tasks for the same key run one at a time in
 * arrival order; different keys never wait for each other. Keys are dropped
 * once idle, so memory is bounded by the number of tasks in flight.
 */
class KeyedLock {
    constructor() {
        this.tails = new Map(); // key -> promise settling after the last queued task
    }

    async run(key, task) {
        const previous = this.tails.get(key) || Promise.resolve();
        const current = previous.then(() => task());
        const tail = current.then(() => {}, () => {}); // a failed task must not block the next one
        this.tails.set(key, tail);
        try {
            return await current;
        } finally {
            if (this.tails.get(key) === tail) this.tails.delete(key);
        }
    }

    get size() {
        return this.tails.size;
    }
}

module.exports = { KeyedLock };
