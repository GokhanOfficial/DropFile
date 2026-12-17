'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ConcurrencyLimiter, RateLimiter, getClientIp } = require('../lib/concurrency');

test('upload and download slots have independent caps and idempotent releases', () => {
    const limits = { maxUploads: 2, maxDownloads: 1, maxTotal: 4 };
    const pool = new ConcurrencyLimiter(limits);
    const first = pool.acquire('upload');
    const second = pool.acquire('upload');
    assert.equal(first.acquired, true);
    assert.equal(second.acquired, true);
    assert.equal(pool.acquire('upload').acquired, false);
    const download = pool.acquire('download');
    assert.equal(download.acquired, true);
    assert.equal(pool.acquire('download').acquired, false);
    assert.deepEqual(pool.stats(), { ...limits, uploads: 2, downloads: 1, total: 3 });

    first.release();
    first.release();
    assert.deepEqual(pool.stats(), { ...limits, uploads: 1, downloads: 1, total: 2 });
    second.release();
    download.release();
    download.release();
    assert.deepEqual(pool.stats(), { ...limits, uploads: 0, downloads: 0, total: 0 });
});

test('maxTotal blocks both kinds until a shared slot is released', () => {
    const pool = new ConcurrencyLimiter({ maxUploads: 2, maxDownloads: 2, maxTotal: 2 });
    const up = pool.acquire('upload');
    const down = pool.acquire('download');
    assert.equal(pool.acquire('upload').acquired, false);
    assert.equal(pool.acquire('download').acquired, false);
    up.release();
    const next = pool.acquire('download');
    assert.equal(next.acquired, true);
    down.release();
    next.release();
    assert.equal(pool.total, 0);
});

test('rate windows are per client, round Retry-After up and reset at the boundary', () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 2, windowMs: 2500, now: () => now });
    assert.equal(limiter.hit('a').allowed, true);
    const second = limiter.hit('a');
    assert.equal(second.allowed, true);
    assert.equal(second.remaining, 0);
    const blocked = limiter.hit('a');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 3);
    assert.equal(limiter.hit('b').allowed, true);
    now = 2499;
    const last = limiter.hit('a');
    assert.equal(last.allowed, false);
    assert.equal(last.retryAfterSeconds, 1);
    now = 2500;
    const renewed = limiter.hit('a');
    assert.equal(renewed.allowed, true);
    assert.equal(renewed.remaining, 1);
    assert.equal(renewed.resetAt, 5000);
});

test('maxEntries evicts the oldest active window even if it was hit again', () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 1, maxEntries: 2, windowMs: 1000, now: () => now++ });
    limiter.hit('oldest');
    limiter.hit('second');
    assert.equal(limiter.hit('oldest').allowed, false);
    assert.equal(limiter.hit('new').allowed, true);
    assert.equal(limiter.size, 2);
    assert.equal(limiter.hit('second').allowed, false);
    assert.equal(limiter.hit('oldest').allowed, true);
    assert.equal(limiter.size, 2);
});

test('client IP: X-Real-IP from a private-network proxy, never X-Forwarded-For', () => {
    function ip({ realIp, xff, peer = '::ffff:10.250.0.24' } = {}, trustProxy = true) {
        const headers = {};
        if (realIp !== undefined) headers['x-real-ip'] = realIp;
        if (xff !== undefined) headers['x-forwarded-for'] = xff;
        return getClientIp({ socket: { remoteAddress: peer }, headers }, trustProxy);
    }
    // Traefik behind Cloudflare: X-Real-IP is the visitor; XFF is
    // "<client-written...>, <visitor>, <cf-edge>" and neither end is usable.
    assert.equal(ip({ realIp: '192.0.2.1', xff: 'spoofed-1.2.3.4, 192.0.2.1, 104.23.243.120' }), '192.0.2.1');
    assert.equal(ip({ realIp: ' ::ffff:192.0.2.5 ' }), '192.0.2.5');
    assert.equal(ip({ realIp: '2001:DB8::1' }), '2001:db8::1');
    // The first XFF entry is client-controlled: it must never become the key.
    assert.equal(ip({ xff: '203.0.113.77, 192.0.2.1' }), '10.250.0.24');
    // Without trustProxy the socket wins.
    assert.equal(ip({ realIp: '192.0.2.1' }, false), '10.250.0.24');
    // A public peer is not our proxy: its headers are ignored even with trustProxy.
    assert.equal(ip({ realIp: '192.0.2.1', peer: '198.51.100.9' }), '198.51.100.9');
    for (const invalid of ['', 'not-an-ip', '192.0.2.1, 192.0.2.2', '999.1.1.1', ' '.repeat(100) + '1']) {
        assert.equal(ip({ realIp: invalid }), '10.250.0.24');
    }
    assert.equal(ip({ realIp: ['192.0.2.1', '192.0.2.2'] }), '10.250.0.24');
});
