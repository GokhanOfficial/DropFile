'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_AUTO_RETRIES, shouldAutoRetry, parseRetryAfter, formatWait } = require('../public/js/retry');

test('only 429 and 503 are retried automatically, a limited number of times', () => {
    for (const status of [429, 503]) {
        assert.equal(shouldAutoRetry(status, 0), true);
        assert.equal(shouldAutoRetry(status, MAX_AUTO_RETRIES), false);
    }
    for (const status of [0, 200, 400, 408, 409, 413, 500, 502]) assert.equal(shouldAutoRetry(status, 0), false);
});

test('Retry-After accepts seconds and HTTP dates and falls back to a sane wait', () => {
    const now = Date.parse('Tue, 22 Dec 2026 12:00:00 GMT');
    assert.equal(parseRetryAfter('37', now), 37);
    assert.equal(parseRetryAfter('Tue, 22 Dec 2026 12:01:30 GMT', now), 90);
    assert.equal(parseRetryAfter('Tue, 22 Dec 2026 11:00:00 GMT', now), 1);
    assert.equal(parseRetryAfter('0', now), 1);
    assert.equal(parseRetryAfter('999999', now), 3600);
    for (const bad of [null, undefined, '', 'soon']) assert.equal(parseRetryAfter(bad, now), 10);
});

test('formatWait', () => {
    assert.equal(formatWait(9.2), '10 sn');
    assert.equal(formatWait(75), '1 dk 15 sn');
});
