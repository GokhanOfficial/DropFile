'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { KeyedLock } = require('../lib/keyed-lock');

test('same key runs in order without overlap; other keys do not wait', async () => {
    const lock = new KeyedLock();
    const log = [];
    const task = (name, ms) => async () => {
        log.push(`${name}+`);
        await sleep(ms);
        log.push(`${name}-`);
        return name;
    };
    const results = await Promise.all([
        lock.run('a', task('a1', 30)),
        lock.run('a', task('a2', 1)),
        lock.run('b', task('b1', 1))
    ]);
    assert.deepEqual(results, ['a1', 'a2', 'b1']);
    assert.deepEqual(log.filter(l => l.startsWith('a')), ['a1+', 'a1-', 'a2+', 'a2-']);
    assert.ok(log.indexOf('b1-') < log.indexOf('a1-'));
    assert.equal(lock.size, 0);
});

test('a failing task rejects its caller only and releases the key', async () => {
    const lock = new KeyedLock();
    const failed = lock.run('a', () => { throw new Error('boom'); });
    const next = lock.run('a', () => 'ok');
    await assert.rejects(failed, /boom/);
    assert.equal(await next, 'ok');
    assert.equal(lock.size, 0);
});
