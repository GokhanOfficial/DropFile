'use strict';

const net = require('net');

function positiveInt(value, fallback) {
    const n = typeof value === 'number' ? value : parseInt(value, 10);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Global stream-slot limiter. Separate caps for uploads and downloads plus a
 * shared total cap. `release()` is idempotent, so it can safely be wired to
 * every exit path (finish / close / error / aborted).
 */
class ConcurrencyLimiter {
    constructor(options = {}) {
        this.maxUploads = positiveInt(options.maxUploads, positiveInt(process.env.MAX_CONCURRENT_UPLOADS, 4));
        this.maxDownloads = positiveInt(options.maxDownloads, positiveInt(process.env.MAX_CONCURRENT_DOWNLOADS, 8));
        this.maxTotal = positiveInt(options.maxTotal, positiveInt(process.env.MAX_TOTAL_STREAMS, 10));
        this.active = { upload: 0, download: 0 };
    }

    get total() {
        return this.active.upload + this.active.download;
    }

    acquire(kind) {
        if (kind !== 'upload' && kind !== 'download') {
            throw new TypeError(`Unknown stream kind: ${kind}`);
        }
        const cap = kind === 'upload' ? this.maxUploads : this.maxDownloads;
        if (this.active[kind] >= cap || this.total >= this.maxTotal) {
            return { acquired: false };
        }
        this.active[kind] += 1;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            this.active[kind] = Math.max(0, this.active[kind] - 1);
        };
        return { acquired: true, release };
    }

    stats() {
        return {
            uploads: this.active.upload,
            downloads: this.active.download,
            total: this.total,
            maxUploads: this.maxUploads,
            maxDownloads: this.maxDownloads,
            maxTotal: this.maxTotal
        };
    }
}

/**
 * Fixed-window per-key (IP) rate limiter with bounded memory.
 */
class RateLimiter {
    constructor(options = {}) {
        this.max = positiveInt(options.max, 20);
        this.windowMs = positiveInt(options.windowMs, 15 * 60 * 1000);
        this.maxEntries = positiveInt(options.maxEntries, 10000);
        this.entries = new Map(); // key -> { count, resetAt }; insertion order == window start order
        this.lastPrune = Date.now();
        this.now = typeof options.now === 'function' ? options.now : Date.now;
    }

    _prune(now) {
        for (const [key, entry] of this.entries) {
            if (entry.resetAt <= now) this.entries.delete(key);
        }
        this.lastPrune = now;
    }

    hit(key) {
        const now = this.now();
        if (now - this.lastPrune >= this.windowMs || this.entries.size >= this.maxEntries) {
            this._prune(now);
        }

        let entry = this.entries.get(key);
        if (entry && entry.resetAt <= now) {
            this.entries.delete(key);
            entry = undefined;
        }
        if (!entry) {
            // Still full after pruning: evict the oldest windows first.
            while (this.entries.size >= this.maxEntries) {
                const oldest = this.entries.keys().next().value;
                this.entries.delete(oldest);
            }
            entry = { count: 0, resetAt: now + this.windowMs };
            this.entries.set(key, entry);
        }

        entry.count += 1;
        const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
        if (entry.count > this.max) {
            return { allowed: false, remaining: 0, retryAfterSeconds, resetAt: entry.resetAt };
        }
        return { allowed: true, remaining: this.max - entry.count, retryAfterSeconds, resetAt: entry.resetAt };
    }

    get size() {
        return this.entries.size;
    }
}

function normalizeIp(ip) {
    if (typeof ip !== 'string') return null;
    let value = ip.trim();
    if (value.startsWith('[') && value.includes(']')) {
        value = value.slice(1, value.indexOf(']'));
    }
    if (value.toLowerCase().startsWith('::ffff:') && net.isIPv4(value.slice(7))) {
        value = value.slice(7);
    }
    return net.isIP(value) ? value.toLowerCase() : null;
}

/**
 * Client IP for rate limiting. Without TRUST_PROXY only the socket peer is
 * used; X-Forwarded-For is attacker-controlled unless a trusted proxy sets it.
 */
// True for loopback, RFC 1918, CGNAT/Tailscale, link-local and IPv6 ULA
// addresses: the networks a reverse proxy in front of this process lives on.
function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254);
    }
    return ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
}

// The rate-limit key. Behind Cloudflare -> Traefik the request carries
//   X-Real-IP:       <visitor>                        (Traefik sets it)
//   X-Forwarded-For: <client-written...>, <visitor>, <cf-edge>
// The first XFF entry is whatever the client typed, so keying on it lets one
// client mint a fresh bucket per request; the last is a Cloudflare edge shared
// by everyone in a region. X-Real-IP is a single value the edge proxy
// overwrites, so it is the only header used, and only when the TCP peer is on
// a private network (our proxy) and TRUST_PROXY is on.
function getClientIp(req, trustProxy = false) {
    const socketIp = normalizeIp(req.socket && req.socket.remoteAddress) || 'unknown';
    if (!trustProxy || !isPrivateIp(socketIp)) return socketIp;
    const header = req.headers['x-real-ip'];
    if (typeof header !== 'string' || header.length > 64) return socketIp;
    return normalizeIp(header) || socketIp;
}

module.exports = {
    ConcurrencyLimiter,
    RateLimiter,
    getClientIp,
    isPrivateIp,
    normalizeIp
};
