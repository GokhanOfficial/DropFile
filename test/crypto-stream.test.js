'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable, Writable, promises: { pipeline } } = require('node:stream');
const { createEncryptStream, createDecryptStream, decryptV1Buffer } = require('../lib/crypto-stream');

const key = Buffer.alloc(32, 0x31);
const otherKey = Buffer.alloc(32, 0x32);
const chunkSize = 64 * 1024;
const headerSize = 16;
const frameSize = chunkSize + 5 + 16;

function bytes(length) {
    return crypto.createHash('shake256', { outputLength: length }).update('DropFile fixture').digest();
}

function* fragments(data, step) {
    // Repeatable mixed sizes, including splits inside headers and tags.
    let seed = 41;
    for (let i = 0; i < data.length;) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const size = step || 1 + seed % 100000;
        yield data.subarray(i, i + size);
        i += size;
    }
}

async function transform(stream, input, step) {
    const output = [];
    stream.on('data', chunk => output.push(chunk));
    await pipeline(Readable.from(fragments(input, step)), stream);
    return Buffer.concat(output);
}

for (const [size, step] of [
    [1, 1], [chunkSize - 1, 7], [chunkSize, 100000], [chunkSize + 1, 1],
    [8 * chunkSize, 100000], [8 * chunkSize + 19, 0]
]) {
    test(`DF02 round trip: ${size} bytes, ${step || 'seeded mixed'} byte fragments`, async () => {
        const input = bytes(size);
        const encrypted = await transform(createEncryptStream({ key }), input, step);
        assert.equal(encrypted.toString('ascii', 0, 4), 'DF02');
        assert.equal(encrypted.readUInt32BE(4), chunkSize);
        assert.equal(encrypted[15], 0);
        const frames = Math.ceil(size / chunkSize);
        assert.equal(encrypted.length, headerSize + size + 21 * frames);
        for (let i = 0; i < frames; i++) {
            const start = headerSize + i * frameSize;
            assert.equal(encrypted[start], i === frames - 1 ? 1 : 0);
            assert.equal(encrypted.readUInt32BE(start + 1), Math.min(chunkSize, size - i * chunkSize));
        }
        const expectedNoncePrefix = encrypted.subarray(8, 15);
        const output = await transform(createDecryptStream({ key, expectedNoncePrefix }), encrypted, step);
        assert.deepEqual(output, input);
    });
}

test('DF02 frames interoperate with Node ChaCha20-Poly1305 using the documented nonce and AAD', async () => {
    const input = bytes(chunkSize + 11);
    const wire = await transform(createEncryptStream({ key }), input, 8192);
    const header = wire.subarray(0, headerSize);
    for (const index of [0, 1]) {
        const start = headerSize + index * frameSize;
        const size = wire.readUInt32BE(start + 1);
        const suffix = Buffer.alloc(5);
        suffix.writeUInt32BE(index);
        suffix[4] = index === 1 ? 1 : 0;
        const nonce = Buffer.concat([header.subarray(8, 15), suffix]);
        const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
        decipher.setAAD(Buffer.concat([header, suffix]), { plaintextLength: size });
        const end = start + 5 + size;
        decipher.setAuthTag(wire.subarray(end, end + 16));
        const plain = Buffer.concat([decipher.update(wire.subarray(start + 5, end)), decipher.final()]);
        assert.deepEqual(plain, input.subarray(index * chunkSize, (index + 1) * chunkSize));
    }
});

test('DF02 rejects empty input', async () => {
    await assert.rejects(transform(createEncryptStream({ key }), Buffer.alloc(0)), { code: 'DF_EMPTY_INPUT' });
});

function flip(data, index) {
    const copy = Buffer.from(data);
    copy[index] ^= 1;
    return copy;
}

const first = headerSize;
const middle = first + frameSize;
const last = middle + frameSize;

for (const [name, code, validFrames, mutate, options] of [
    ['wrong key', 'DF_AUTH_FAILED', 0, b => b, () => ({ key: otherKey })],
    ['magic', 'DF_BAD_HEADER', 0, b => flip(b, 0)],
    ['invalid chunk size', 'DF_BAD_HEADER', 0, b => { b.writeUInt32BE(0, 4); return b; }],
    ['reserved byte', 'DF_BAD_HEADER', 0, b => flip(b, 15)],
    ['nonce mismatch', 'DF_BAD_HEADER', 0, b => b, b => ({ expectedNoncePrefix: flip(b.subarray(8, 15), 0) })],
    ['altered nonce', 'DF_AUTH_FAILED', 0, b => flip(b, 8)],
    ['unknown flag', 'DF_BAD_FRAME', 0, b => { b[first] = 2; return b; }],
    ['zero frame length', 'DF_BAD_FRAME', 1, b => { b.writeUInt32BE(0, middle + 1); return b; }],
    ['oversized frame', 'DF_BAD_FRAME', 1, b => flip(b, middle + 4)],
    ['middle ciphertext', 'DF_AUTH_FAILED', 1, b => flip(b, middle + 5)],
    ['final ciphertext', 'DF_AUTH_FAILED', 2, b => flip(b, last + 5)],
    ['middle Poly1305 tag', 'DF_AUTH_FAILED', 1, b => flip(b, last - 1)],
    ['swapped frames', 'DF_AUTH_FAILED', 0, b => Buffer.concat([
        b.subarray(0, first), b.subarray(middle, last), b.subarray(first, middle), b.subarray(last)
    ])],
    ['missing final frame', 'DF_TRUNCATED', 2, b => b.subarray(0, last)],
    ['incomplete final tag', 'DF_TRUNCATED', 2, b => b.subarray(0, -1)],
    ['cleared final flag', 'DF_AUTH_FAILED', 2, b => flip(b, last)],
    ['trailing data', 'DF_TRAILING_DATA', 2, b => Buffer.concat([b, Buffer.of(1)])]
]) {
    test(`DF02 rejects ${name} without releasing unauthenticated bytes`, async () => {
        const input = bytes(3 * chunkSize);
        const encrypted = await transform(createEncryptStream({ key }), input, input.length);
        const decrypt = createDecryptStream({ key, ...options?.(encrypted) });
        const released = [];
        decrypt.on('data', chunk => released.push(chunk));
        await assert.rejects(pipeline(Readable.from([mutate(encrypted)]), decrypt), { code });
        assert.deepEqual(Buffer.concat(released), input.subarray(0, validFrames * chunkSize));
    });
}

test('v1 decrypts IV || tag || ciphertext and rejects invalid keys, IVs and payloads', () => {
    const input = bytes(1001);
    const iv = Buffer.alloc(16, 0xab);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
    const blob = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    assert.deepEqual(decryptV1Buffer(blob, key, iv), input);
    assert.throws(() => decryptV1Buffer(blob, otherKey, iv), { code: 'DF_AUTH_FAILED' });
    assert.throws(() => decryptV1Buffer(blob, key, flip(iv, 0)), { code: 'DF_V1_IV_MISMATCH' });
    assert.throws(() => decryptV1Buffer(blob.subarray(0, 31), key), { code: 'DF_V1_INVALID' });
    assert.throws(() => decryptV1Buffer(flip(blob, 32), key), { code: 'DF_AUTH_FAILED' });
});

test('8 MiB DF02 pipeline keeps bounded input in flight and verifies every byte', async () => {
    const total = 8 * 1024 * 1024;
    let sent = 0;
    let received = 0;
    let maxPending = 0;
    const baseline = process.memoryUsage.rss();
    let peak = baseline;
    function* source() {
        while (sent < total) {
            const block = Buffer.alloc(chunkSize, sent / chunkSize);
            sent += block.length;
            maxPending = Math.max(maxPending, sent - received);
            yield block;
        }
    }
    const sink = new Writable({
        write(block, encoding, callback) {
            peak = Math.max(peak, process.memoryUsage.rss());
            const expected = Buffer.alloc(chunkSize, received / chunkSize);
            if (!block.equals(expected)) return callback(new Error(`Mismatch at offset ${received}`));
            received += block.length;
            callback();
        }
    });
    await pipeline(Readable.from(source(), { highWaterMark: 1 }),
        createEncryptStream({ key }), createDecryptStream({ key }), sink);
    assert.equal(received, total);
    // In-flight data is deterministic. RSS also includes allocator and GC overhead.
    assert.ok(maxPending <= 8 * chunkSize, `Buffered ${maxPending} bytes`);
    assert.ok(peak - baseline < 64 * 1024 * 1024, `RSS grew by ${peak - baseline} bytes`);
});
