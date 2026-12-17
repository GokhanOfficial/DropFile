'use strict';

/**
 * DropFile streaming encryption — format "DF02".
 *
 * Chunked ChaCha20-Poly1305 AEAD with O(1) memory in both directions.
 *
 * Wire format
 *   header (16 B): MAGIC "DF02" (4) || chunkSize uint32BE (4) || noncePrefix (7) || reserved 0x00 (1)
 *   frame i (i = 0, 1, 2, ...):
 *     flags (1 B: 0x00 = intermediate, 0x01 = final)
 *     length (uint32BE, 1 <= length <= chunkSize)
 *     ciphertext (length B)
 *     tag (16 B Poly1305)
 *   nonce_i (12 B) = noncePrefix (7) || uint32BE(i) (4) || flags (1)
 *   aad_i   (21 B) = header (16) || uint32BE(i) (4) || flags (1)
 *
 * Binding the header, the chunk index and the final flag into both the nonce
 * and the AAD prevents chunk reordering, chunk dropping, header tampering and
 * truncation (a stream is only valid if it ends with exactly one final frame).
 */

const crypto = require('crypto');
const { Transform } = require('stream');

const MAGIC = Buffer.from('DF02', 'ascii');
const DEFAULT_CHUNK_SIZE = 65536;
const MIN_CHUNK_SIZE = 1024;
const MAX_CHUNK_SIZE = 1048576;
const KEY_LENGTH = 32;
const NONCE_PREFIX_LENGTH = 7;
const TAG_LENGTH = 16;
const HEADER_LENGTH = 16;
const FRAME_HEADER_LENGTH = 5; // flags (1) + length (4)
const FRAME_OVERHEAD = FRAME_HEADER_LENGTH + TAG_LENGTH; // 21
const MAX_CHUNK_INDEX = 0xffffffff;

const FLAG_INTERMEDIATE = 0x00;
const FLAG_FINAL = 0x01;

const AEAD_ALGORITHM = 'chacha20-poly1305';

// Legacy v1 (AES-256-GCM, whole-buffer) constants
const V1_ALGORITHM = 'aes-256-gcm';
const V1_IV_LENGTH = 16;
const V1_TAG_LENGTH = 16;

function streamError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}

function assertKey(key) {
    if (!Buffer.isBuffer(key) || key.length !== KEY_LENGTH) {
        throw streamError('DF_BAD_KEY', `Key must be a ${KEY_LENGTH}-byte Buffer`);
    }
}

function isValidChunkSize(chunkSize) {
    return Number.isInteger(chunkSize) && chunkSize >= MIN_CHUNK_SIZE && chunkSize <= MAX_CHUNK_SIZE;
}

function buildHeader(chunkSize, noncePrefix) {
    const header = Buffer.alloc(HEADER_LENGTH);
    MAGIC.copy(header, 0);
    header.writeUInt32BE(chunkSize, 4);
    noncePrefix.copy(header, 8);
    header[15] = 0x00;
    return header;
}

function buildNonce(noncePrefix, index, flags) {
    const nonce = Buffer.alloc(12);
    noncePrefix.copy(nonce, 0);
    nonce.writeUInt32BE(index, 7);
    nonce[11] = flags;
    return nonce;
}

function buildAad(header, index, flags) {
    const aad = Buffer.alloc(HEADER_LENGTH + 5);
    header.copy(aad, 0);
    aad.writeUInt32BE(index, HEADER_LENGTH);
    aad[HEADER_LENGTH + 4] = flags;
    return aad;
}

/**
 * Upper bound of the encrypted size for a plaintext of `plainSize` bytes.
 */
function encryptedSizeFor(plainSize, chunkSize = DEFAULT_CHUNK_SIZE) {
    const chunks = Math.max(1, Math.ceil(plainSize / chunkSize));
    return HEADER_LENGTH + plainSize + chunks * FRAME_OVERHEAD;
}

/**
 * Small FIFO of Buffers that lets us take exactly N bytes without repeatedly
 * concatenating the whole backlog.
 */
class ByteQueue {
    constructor() {
        this.buffers = [];
        this.head = 0;
        this.length = 0;
    }

    push(buf) {
        if (buf.length) {
            this.buffers.push(buf);
            this.length += buf.length;
        }
    }

    _compactIfNeeded() {
        if (this.head === this.buffers.length) {
            this.buffers.length = 0;
            this.head = 0;
        } else if (this.head > 64 && this.head * 2 >= this.buffers.length) {
            this.buffers = this.buffers.slice(this.head);
            this.head = 0;
        }
    }

    take(n) {
        if (n > this.length) throw new RangeError('ByteQueue underflow');
        if (n === 0) return Buffer.alloc(0);
        const first = this.buffers[this.head];
        if (first.length === n) {
            this.buffers[this.head] = null;
            this.head += 1;
            this.length -= n;
            this._compactIfNeeded();
            return first;
        }
        if (first.length > n) {
            this.buffers[this.head] = first.subarray(n);
            this.length -= n;
            return first.subarray(0, n);
        }
        const out = Buffer.allocUnsafe(n);
        let offset = 0;
        while (offset < n) {
            const headBuf = this.buffers[this.head];
            const need = n - offset;
            if (headBuf.length <= need) {
                headBuf.copy(out, offset);
                offset += headBuf.length;
                this.buffers[this.head] = null;
                this.head += 1;
            } else {
                headBuf.copy(out, offset, 0, need);
                this.buffers[this.head] = headBuf.subarray(need);
                offset += need;
            }
        }
        this.length -= n;
        this._compactIfNeeded();
        return out;
    }
}

class EncryptStream extends Transform {
    constructor({ key, chunkSize = DEFAULT_CHUNK_SIZE } = {}) {
        super();
        assertKey(key);
        if (!isValidChunkSize(chunkSize)) {
            throw streamError('DF_BAD_CHUNK_SIZE', `chunkSize must be an integer in ${MIN_CHUNK_SIZE}..${MAX_CHUNK_SIZE}`);
        }
        this.key = key;
        this.chunkSize = chunkSize;
        this.noncePrefix = crypto.randomBytes(NONCE_PREFIX_LENGTH);
        this.header = buildHeader(chunkSize, this.noncePrefix);
        this.index = 0;
        this.queue = new ByteQueue();
        this.headerSent = false;
        this.bytesIn = 0;
        this.bytesOut = 0;
    }

    _pushOut(buf) {
        this.bytesOut += buf.length;
        this.push(buf);
    }

    _seal(plaintext, flags) {
        if (this.index > MAX_CHUNK_INDEX) {
            throw streamError('DF_TOO_MANY_CHUNKS', 'Chunk index overflow');
        }
        const nonce = buildNonce(this.noncePrefix, this.index, flags);
        const aad = buildAad(this.header, this.index, flags);
        const cipher = crypto.createCipheriv(AEAD_ALGORITHM, this.key, nonce, { authTagLength: TAG_LENGTH });
        cipher.setAAD(aad, { plaintextLength: plaintext.length });
        const ct1 = cipher.update(plaintext);
        const ct2 = cipher.final();
        const tag = cipher.getAuthTag();

        const frame = Buffer.allocUnsafe(FRAME_HEADER_LENGTH + plaintext.length + TAG_LENGTH);
        frame[0] = flags;
        frame.writeUInt32BE(plaintext.length, 1);
        ct1.copy(frame, FRAME_HEADER_LENGTH);
        ct2.copy(frame, FRAME_HEADER_LENGTH + ct1.length);
        tag.copy(frame, FRAME_HEADER_LENGTH + plaintext.length);
        this.index += 1;
        this._pushOut(frame);
    }

    _transform(chunk, encoding, callback) {
        try {
            if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk, encoding);
            if (chunk.length === 0) return callback();
            if (!this.headerSent) {
                this.headerSent = true;
                this._pushOut(this.header);
            }
            this.bytesIn += chunk.length;
            this.queue.push(chunk);
            // Only emit a chunk when we know more data follows it (strictly
            // greater), so the last chunk can always be flagged as final.
            while (this.queue.length > this.chunkSize) {
                this._seal(this.queue.take(this.chunkSize), FLAG_INTERMEDIATE);
            }
            callback();
        } catch (err) {
            callback(err);
        }
    }

    _flush(callback) {
        try {
            if (this.bytesIn === 0) {
                return callback(streamError('DF_EMPTY_INPUT', 'Cannot encrypt empty input'));
            }
            this._seal(this.queue.take(this.queue.length), FLAG_FINAL);
            callback();
        } catch (err) {
            callback(err);
        }
    }
}

const STATE_HEADER = 0;
const STATE_FRAME_HEADER = 1;
const STATE_FRAME_BODY = 2;
const STATE_DONE = 3;

class DecryptStream extends Transform {
    constructor({ key, expectedNoncePrefix } = {}) {
        super();
        assertKey(key);
        if (expectedNoncePrefix != null) {
            if (!Buffer.isBuffer(expectedNoncePrefix) || expectedNoncePrefix.length !== NONCE_PREFIX_LENGTH) {
                throw streamError('DF_BAD_NONCE_PREFIX', `expectedNoncePrefix must be a ${NONCE_PREFIX_LENGTH}-byte Buffer`);
            }
        }
        this.key = key;
        this.expectedNoncePrefix = expectedNoncePrefix || null;
        this.queue = new ByteQueue();
        this.state = STATE_HEADER;
        this.header = null;
        this.chunkSize = 0;
        this.noncePrefix = null;
        this.index = 0;
        this.frameFlags = 0;
        this.frameLength = 0;
        this.seenFinal = false;
        this.bytesIn = 0;
        this.bytesOut = 0;
    }

    _parseHeader(header) {
        if (!header.subarray(0, 4).equals(MAGIC)) {
            throw streamError('DF_BAD_HEADER', 'Invalid magic');
        }
        const chunkSize = header.readUInt32BE(4);
        if (!isValidChunkSize(chunkSize)) {
            throw streamError('DF_BAD_HEADER', 'Invalid chunk size');
        }
        if (header[15] !== 0x00) {
            throw streamError('DF_BAD_HEADER', 'Invalid reserved byte');
        }
        const noncePrefix = Buffer.from(header.subarray(8, 8 + NONCE_PREFIX_LENGTH));
        if (this.expectedNoncePrefix && !crypto.timingSafeEqual(noncePrefix, this.expectedNoncePrefix)) {
            throw streamError('DF_BAD_HEADER', 'Nonce prefix mismatch');
        }
        this.header = Buffer.from(header);
        this.chunkSize = chunkSize;
        this.noncePrefix = noncePrefix;
    }

    _open(body) {
        if (this.index > MAX_CHUNK_INDEX) {
            throw streamError('DF_TOO_MANY_CHUNKS', 'Chunk index overflow');
        }
        const ciphertext = body.subarray(0, this.frameLength);
        const tag = body.subarray(this.frameLength);
        const nonce = buildNonce(this.noncePrefix, this.index, this.frameFlags);
        const aad = buildAad(this.header, this.index, this.frameFlags);
        const decipher = crypto.createDecipheriv(AEAD_ALGORITHM, this.key, nonce, { authTagLength: TAG_LENGTH });
        decipher.setAAD(aad, { plaintextLength: ciphertext.length });
        decipher.setAuthTag(tag);
        let plaintext;
        try {
            const p1 = decipher.update(ciphertext);
            const p2 = decipher.final(); // throws if the tag does not verify
            plaintext = p2.length ? Buffer.concat([p1, p2]) : p1;
        } catch (err) {
            throw streamError('DF_AUTH_FAILED', 'Authentication failed');
        }
        // Only reached after Poly1305 verification succeeded.
        this.index += 1;
        this.bytesOut += plaintext.length;
        this.push(plaintext);
    }

    _transform(chunk, encoding, callback) {
        try {
            if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk, encoding);
            if (chunk.length === 0) return callback();
            this.bytesIn += chunk.length;
            if (this.state === STATE_DONE) {
                throw streamError('DF_TRAILING_DATA', 'Trailing data after final chunk');
            }
            this.queue.push(chunk);

            for (;;) {
                if (this.state === STATE_HEADER) {
                    if (this.queue.length < HEADER_LENGTH) break;
                    this._parseHeader(this.queue.take(HEADER_LENGTH));
                    this.state = STATE_FRAME_HEADER;
                } else if (this.state === STATE_FRAME_HEADER) {
                    if (this.queue.length < FRAME_HEADER_LENGTH) break;
                    const fh = this.queue.take(FRAME_HEADER_LENGTH);
                    const flags = fh[0];
                    const length = fh.readUInt32BE(1);
                    if (flags !== FLAG_INTERMEDIATE && flags !== FLAG_FINAL) {
                        throw streamError('DF_BAD_FRAME', 'Invalid frame flags');
                    }
                    if (length < 1 || length > this.chunkSize) {
                        throw streamError('DF_BAD_FRAME', 'Invalid frame length');
                    }
                    // Intermediate frames are always exactly chunkSize long.
                    if (flags === FLAG_INTERMEDIATE && length !== this.chunkSize) {
                        throw streamError('DF_BAD_FRAME', 'Invalid intermediate frame length');
                    }
                    this.frameFlags = flags;
                    this.frameLength = length;
                    this.state = STATE_FRAME_BODY;
                } else if (this.state === STATE_FRAME_BODY) {
                    const need = this.frameLength + TAG_LENGTH;
                    if (this.queue.length < need) break;
                    if (this.frameFlags === FLAG_FINAL && this.queue.length > need) {
                        // Reject before releasing the final plaintext chunk.
                        throw streamError('DF_TRAILING_DATA', 'Trailing data after final chunk');
                    }
                    this._open(this.queue.take(need));
                    if (this.frameFlags === FLAG_FINAL) {
                        this.seenFinal = true;
                        this.state = STATE_DONE;
                        if (this.queue.length > 0) {
                            throw streamError('DF_TRAILING_DATA', 'Trailing data after final chunk');
                        }
                        break;
                    }
                    this.state = STATE_FRAME_HEADER;
                } else {
                    break;
                }
            }
            callback();
        } catch (err) {
            callback(err);
        }
    }

    _flush(callback) {
        if (this.seenFinal !== true || this.queue.length !== 0) {
            return callback(streamError('DF_TRUNCATED', 'Truncated stream'));
        }
        callback();
    }
}

function createEncryptStream(options) {
    return new EncryptStream(options);
}

function createDecryptStream(options) {
    return new DecryptStream(options);
}

/**
 * Legacy v1 records: AES-256-GCM over the whole file.
 * Layout: iv (16) || tag (16) || ciphertext.
 */
function decryptV1Buffer(encrypted, key, expectedIv) {
    if (!Buffer.isBuffer(encrypted) || encrypted.length < V1_IV_LENGTH + V1_TAG_LENGTH) {
        throw streamError('DF_V1_INVALID', 'Invalid encrypted payload');
    }
    assertKey(key);
    const storedIv = encrypted.subarray(0, V1_IV_LENGTH);
    if (expectedIv != null) {
        if (!Buffer.isBuffer(expectedIv) || expectedIv.length !== V1_IV_LENGTH
            || !crypto.timingSafeEqual(storedIv, expectedIv)) {
            throw streamError('DF_V1_IV_MISMATCH', 'IV mismatch');
        }
    }
    const tag = encrypted.subarray(V1_IV_LENGTH, V1_IV_LENGTH + V1_TAG_LENGTH);
    const payload = encrypted.subarray(V1_IV_LENGTH + V1_TAG_LENGTH);
    const decipher = crypto.createDecipheriv(V1_ALGORITHM, key, storedIv, { authTagLength: V1_TAG_LENGTH });
    decipher.setAuthTag(tag);
    try {
        return Buffer.concat([decipher.update(payload), decipher.final()]);
    } catch (err) {
        throw streamError('DF_AUTH_FAILED', 'Authentication failed');
    }
}

module.exports = {
    MAGIC,
    DEFAULT_CHUNK_SIZE,
    MIN_CHUNK_SIZE,
    MAX_CHUNK_SIZE,
    KEY_LENGTH,
    NONCE_PREFIX_LENGTH,
    TAG_LENGTH,
    HEADER_LENGTH,
    FRAME_OVERHEAD,
    FLAG_INTERMEDIATE,
    FLAG_FINAL,
    EncryptStream,
    DecryptStream,
    createEncryptStream,
    createDecryptStream,
    decryptV1Buffer,
    encryptedSizeFor,
    isValidChunkSize
};
