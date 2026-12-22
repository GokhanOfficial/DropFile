'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { watchUpload } = require('../lib/upload-guard');

function watch(options) {
    const req = new EventEmitter();
    const stalls = [];
    const stop = watchUpload(req, {
        idleMs: 100, minBytesPerSec: 0, windowMs: 100,
        isBackpressured: () => false, onStall: reason => stalls.push(reason), ...options
    });
    return { req, stalls, stop };
}

test('time spent waiting for the storage service is not charged to the client', async () => {
    let blocked = true;
    const { stalls } = watch({ minBytesPerSec: 1000, isBackpressured: () => blocked });
    await sleep(300);
    assert.deepEqual(stalls, []);
    blocked = false;
    await sleep(300);
    assert.equal(stalls.length, 1); // reported once, then the watch ends
});

test('a client above the minimum speed is left alone, and end or stop() ends the watch', async () => {
    const first = watch({ minBytesPerSec: 1000 });
    for (let i = 0; i < 15; i++) {
        first.req.emit('data', Buffer.alloc(1000));
        await sleep(20);
    }
    assert.deepEqual(first.stalls, []);
    first.req.emit('end');
    const second = watch();
    second.stop();
    await sleep(250);
    assert.deepEqual([first.stalls, second.stalls], [[], []]);
    assert.equal(first.req.listenerCount('data'), 0);
});
