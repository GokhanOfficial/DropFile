'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pipeline, Transform, Writable } = require('stream');
const Busboy = require('busboy');

const {
    createEncryptStream,
    createDecryptStream,
    decryptV1Buffer,
    DEFAULT_CHUNK_SIZE,
    KEY_LENGTH,
    NONCE_PREFIX_LENGTH,
    FRAME_OVERHEAD,
    isValidChunkSize
} = require('./lib/crypto-stream');
const { ConcurrencyLimiter, RateLimiter, getClientIp, isPrivateIp, normalizeIp } = require('./lib/concurrency');
const { KeyedLock } = require('./lib/keyed-lock');
const { watchUpload } = require('./lib/upload-guard');

const PORT = parseInt(process.env.PORT, 10) || 9392;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject'
};

const DEFAULT_MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB
const ID_LENGTH = 12; // bytes -> 16 url-safe base64 chars
const ID_PATTERN = '[A-Za-z0-9_-]{1,64}';
// User-chosen links: 3-64 chars, letters/digits/-/_, must start and end
// with a letter or digit. Always a subset of ID_PATTERN.
const SLUG_MIN_LENGTH = 3;
const SLUG_MAX_LENGTH = 64;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,62}[A-Za-z0-9]$/;
const V1_IV_LENGTH = 16;
const V1_OVERHEAD = 32; // iv (16) + tag (16)

const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 172800; // 48 hours
const DEFAULT_TTL_SECONDS = 86400;
const TMPFILES_EXPIRE_STEPS = [3600, 21600, 86400, 172800];

const MAX_UPSTREAM_JSON_BYTES = 64 * 1024;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_FILENAME_LENGTH = 255;

const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
const HEADERS_TIMEOUT_MS = 30 * 1000;
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60 * 1000;
const DEFAULT_UPLOAD_MIN_BYTES_PER_SEC = 4096;
const DEFAULT_UPLOAD_MIN_RATE_WINDOW_MS = 120 * 1000;
const REJECT_LINGER_MS = 5000;
const DEFAULT_HEALTH_CACHE_MS = 5000;
const TOO_MANY_LOOKUPS = 'Çok fazla istek gönderildi. Lütfen daha sonra tekrar deneyin.';

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;
const HOST_PATTERN = /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/i;

const LUCIDE_SCRIPT = '<script src="/vendor/lucide-1.21.0.min.js"></script>';
const ICONS_INIT_SCRIPT = '<script src="/js/icons-init.js" defer></script>';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatBytes(bytes, decimals = 2) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

function sanitizeMimeType(mimeType) {
    if (typeof mimeType !== 'string') return 'application/octet-stream';
    const value = mimeType.trim();
    return MIME_PATTERN.test(value) ? value.toLowerCase() : 'application/octet-stream';
}

function sanitizeFileName(name) {
    let value = typeof name === 'string' ? name : '';
    // Strip control characters (incl. CR/LF/NUL) and path separators.
    value = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[\\/]+/g, '_').trim();
    if (value.length > MAX_FILENAME_LENGTH) value = value.slice(0, MAX_FILENAME_LENGTH);
    return value || 'file';
}

function buildContentDisposition(name) {
    const clean = sanitizeFileName(name).replace(/\s+/g, ' ');
    const fallback = clean
        .replace(/[^\x20-\x7e]/g, '_')
        .replace(/["\\%;]/g, '_')
        .trim() || 'file';
    const encoded = encodeURIComponent(clean)
        .replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function normalizeTtlSeconds(value) {
    const ttl = typeof value === 'number' ? value : parseInt(String(value == null ? '' : value).trim(), 10);
    if (!Number.isFinite(ttl) || ttl <= 0) return DEFAULT_TTL_SECONDS;
    if (ttl < MIN_TTL_SECONDS) return MIN_TTL_SECONDS;
    if (ttl > MAX_TTL_SECONDS) return MAX_TTL_SECONDS;
    return Math.floor(ttl);
}

function mapTmpfilesExpire(ttlSeconds) {
    for (const step of TMPFILES_EXPIRE_STEPS) {
        if (ttlSeconds <= step) return step;
    }
    return TMPFILES_EXPIRE_STEPS[TMPFILES_EXPIRE_STEPS.length - 1];
}

function normalizeSlug(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isValidSlug(value) {
    return typeof value === 'string' && SLUG_RE.test(value);
}

function generateId() {
    return crypto.randomBytes(ID_LENGTH).toString('base64url');
}

function parseList(value, fallback) {
    if (Array.isArray(value)) return value.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
    if (typeof value === 'string' && value.trim()) {
        return value.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
    }
    return fallback;
}

function envInt(name) {
    const n = parseInt(process.env[name], 10);
    return Number.isInteger(n) && n > 0 ? n : undefined;
}

function pickInt(...values) {
    for (const v of values) {
        if (Number.isInteger(v) && v > 0) return v;
    }
    return undefined;
}

// Like pickInt, but 0 is meaningful ("disabled").
function pickNonNegativeInt(option, envName, fallback) {
    for (const v of [option, parseInt(process.env[envName], 10)]) {
        if (Number.isInteger(v) && v >= 0) return v;
    }
    return fallback;
}

function setSecurityHeaders(contentType) {
    const headers = {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Cross-Origin-Opener-Policy': 'same-origin'
    };
    if (contentType && String(contentType).startsWith('text/html')) {
        headers['Content-Security-Policy'] = [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self'",
            "font-src 'self'",
            "img-src 'self' data:",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'"
        ].join('; ');
    } else {
        // Non-HTML responses (JSON, assets, downloaded user files) never need
        // to run scripts; lock them down in case a browser renders them.
        headers['Content-Security-Policy'] = "default-src 'none'; frame-ancestors 'none'; sandbox";
    }
    return headers;
}

function sendJson(res, status, data, extraHeaders = {}) {
    if (res.headersSent || res.destroyed) return;
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        ...setSecurityHeaders('application/json'),
        ...extraHeaders
    });
    res.end(body);
}

// Refuse an upload without reading it. The full response goes out at once, but
// the socket keeps draining the body for a moment: closing with unread data
// makes the kernel send a reset, and the client (or the proxy) may then lose
// the status and Retry-After it needs.
function rejectUpload(req, res, status, message, retryAfterSeconds) {
    const body = JSON.stringify({ status: 'error', message });
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        ...setSecurityHeaders('application/json'),
        'Retry-After': String(retryAfterSeconds),
        Connection: 'close'
    });
    res.write(body);
    const finish = () => {
        clearTimeout(timer);
        res.end();
    };
    const timer = setTimeout(finish, REJECT_LINGER_MS);
    res.on('close', () => clearTimeout(timer));
    req.on('error', () => {});
    req.on('end', finish);
    req.resume();
}

function sendText(res, status, text, extraHeaders = {}) {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        ...setSecurityHeaders('text/plain'),
        ...extraHeaders
    });
    res.end(text);
}

function sendHtml(res, status, html, extraHeaders = {}) {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        ...setSecurityHeaders('text/html'),
        ...extraHeaders
    });
    res.end(html); // Node drops the body automatically for HEAD requests
}

function waitForDrain(stream, callback) {
    const onDrain = () => { cleanup(); callback(); };
    const onClose = () => { cleanup(); callback(new Error('Stream closed while waiting for drain')); };
    const cleanup = () => {
        stream.removeListener('drain', onDrain);
        stream.removeListener('close', onClose);
        stream.removeListener('error', onClose);
    };
    stream.on('drain', onDrain);
    stream.on('close', onClose);
    stream.on('error', onClose);
}

function createByteLimiter(maxBytes) {
    let total = 0;
    return new Transform({
        transform(chunk, encoding, callback) {
            total += chunk.length;
            if (total > maxBytes) {
                const err = new Error('Upstream payload exceeds size limit');
                err.code = 'UPSTREAM_TOO_LARGE';
                return callback(err);
            }
            callback(null, chunk);
        }
    });
}

// ---------------------------------------------------------------------------
// HTML templates
// ---------------------------------------------------------------------------

function pageShell(title, mainContent) {
    return `<!DOCTYPE html>
<html lang="tr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(title)} | DropFile</title>
    <link rel="stylesheet" href="/vendor/fonts/fonts.css">
    ${LUCIDE_SCRIPT}
    <link rel="stylesheet" href="/css/style.css">
</head>
<body>
    <div class="bg-glow bg-glow-1"></div>
    <div class="bg-glow bg-glow-2"></div>
    <main class="app-container">
        <header class="app-header">
            <a href="/" class="logo" aria-label="DropFile ana sayfa">
                <i data-lucide="cloud-lightning" class="logo-icon"></i>
                <span class="logo-text">DropFile</span>
            </a>
            <p class="tagline">Geçici ve şifreli dosya paylaşım servisi</p>
        </header>
${mainContent}
        <footer class="app-footer">
            <p>&copy; 2026 DropFile. Tüm hakları saklıdır.</p>
            <p class="footer-note">Süre dolunca bağlantı kapanır ve şifre çözme anahtarı silinir. Depolama hizmetindeki şifreli kopya bir süre daha kalabilir, ama anahtar olmadan okunamaz.</p>
        </footer>
    </main>
    ${ICONS_INIT_SCRIPT}
</body>
</html>
`;
}

function renderNotFoundPage(res, opts = {}) {
    const {
        statusCode = 404,
        title = 'Dosya Bulunamadı',
        message = 'Dosya süresi dolmuş veya silinmiş olabilir.',
        iconName = 'file-x-2',
        reasons = [
            { icon: 'clock', text: 'Seçilen saklama süresi dolmuş olabilir' },
            { icon: 'trash-2', text: 'Dosya kalıcı olarak silinmiş olabilir' },
            { icon: 'link-2-off', text: 'Link hatalı veya eksik olabilir' }
        ],
        headers = {}
    } = opts;

    const reasonsHtml = Array.isArray(reasons) && reasons.length
        ? `<ul class="not-found-reasons">${reasons.map((r) => `
                <li>
                    <i data-lucide="${escapeHtml(r.icon)}"></i>
                    <span>${escapeHtml(r.text)}</span>
                </li>`).join('')}
            </ul>`
        : '';

    const main = `
        <section class="card not-found-card">
            <div class="not-found-icon-circle">
                <i data-lucide="${escapeHtml(iconName)}" class="not-found-icon"></i>
            </div>
            <h1 class="not-found-title">${escapeHtml(title)}</h1>
            <p class="not-found-message">${escapeHtml(message)}</p>

            ${reasonsHtml}

            <a href="/" class="btn btn-primary btn-home">
                <i data-lucide="home"></i> Ana Sayfaya Dön
            </a>

            <p class="security-note">
                <i data-lucide="shield-check" class="note-icon"></i>
                Güvenliğiniz için süre sonunda bağlantı kapanır ve şifre çözme anahtarı silinir.
            </p>
        </section>
`;
    sendHtml(res, statusCode, pageShell(title, main), { 'Cache-Control': 'no-store', ...headers });
}

function renderPreviewPage(res, id, record) {
    const remainingMs = record.expiresAt - Date.now();
    const remainingHours = Math.max(1, Math.ceil(remainingMs / (1000 * 60 * 60)));
    const remainingText = `~${remainingHours} saat`;
    const safeName = escapeHtml(record.originalName);
    const safeMime = escapeHtml(sanitizeMimeType(record.mimeType));
    const downloadLink = `/d/${encodeURIComponent(id)}`;

    const main = `
        <section class="card preview-card">
            <div class="preview-icon-circle">
                <i data-lucide="file-lock-2" class="preview-icon"></i>
            </div>
            <h1 class="preview-filename">${safeName}</h1>

            <div class="preview-meta">
                <div class="meta-item">
                    <i data-lucide="hard-drive"></i>
                    <span>${escapeHtml(formatBytes(record.size))}</span>
                </div>
                <div class="meta-item">
                    <i data-lucide="file-type"></i>
                    <span>${safeMime}</span>
                </div>
                <div class="meta-item">
                    <i data-lucide="clock"></i>
                    <span>${escapeHtml(remainingText)} daha geçerli</span>
                </div>
            </div>

            <a href="${escapeHtml(downloadLink)}" class="btn btn-primary btn-download">
                <i data-lucide="download"></i> Dosyayı İndir
            </a>

            <p class="security-note">
                <i data-lucide="lock" class="note-icon"></i>
                Dosya sunucu tarafında ChaCha20-Poly1305 ile şifreli olarak tutulur; indirme sırasında doğrulanarak çözülür.
            </p>
        </section>
`;
    sendHtml(res, 200, pageShell(record.originalName, main), {
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow'
    });
}

// ---------------------------------------------------------------------------
// Application factory
// ---------------------------------------------------------------------------

function createAppServer(options = {}) {
    const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
    const publicDir = path.resolve(options.publicDir || path.join(__dirname, 'public'));
    const maxFileSize = pickInt(options.maxFileSize, envInt('MAX_FILE_SIZE')) || DEFAULT_MAX_FILE_SIZE;
    const allowHttpUpstream = options.allowHttpUpstream === true;
    const upstreamTimeoutMs = pickInt(options.upstreamTimeoutMs, envInt('UPSTREAM_TIMEOUT_MS')) || 30000;
    const trustProxy = options.trustProxy !== undefined
        ? options.trustProxy === true
        : process.env.TRUST_PROXY === 'true';
    const listenPort = pickInt(options.port) || PORT;

    let uploadHost = options.uploadHost || 'tmpfiles.org';
    let uploadPort = pickInt(options.uploadPort);
    const hostPortMatch = /^([^:\[\]]+):(\d{1,5})$/.exec(uploadHost);
    if (hostPortMatch) {
        uploadHost = hostPortMatch[1];
        uploadPort = uploadPort || parseInt(hostPortMatch[2], 10);
    }
    const uploadPath = options.uploadPath || '/api/v1/upload';
    const uploadProtocol = options.uploadProtocol === 'http:' && allowHttpUpstream ? 'http:' : 'https:';
    const allowedDownloadHosts = parseList(options.allowedDownloadHosts, null)
        || parseList(process.env.ALLOWED_DOWNLOAD_HOSTS, null)
        || ['tmpfiles.org'];

    let publicBaseUrl = options.publicBaseUrl !== undefined ? options.publicBaseUrl : process.env.PUBLIC_BASE_URL;
    if (typeof publicBaseUrl === 'string' && publicBaseUrl.trim()) {
        try {
            const u = new URL(publicBaseUrl.trim());
            publicBaseUrl = (u.protocol === 'https:' || u.protocol === 'http:')
                ? `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
                : null;
        } catch (err) {
            console.error('Invalid PUBLIC_BASE_URL, ignoring');
            publicBaseUrl = null;
        }
    } else {
        publicBaseUrl = null;
    }

    const rateLimitWindowMs = pickInt(options.rateLimitWindowMs, envInt('RATE_LIMIT_WINDOW_MS')) || 15 * 60 * 1000;
    const limiter = new ConcurrencyLimiter({
        maxUploads: options.maxConcurrentUploads,
        maxDownloads: options.maxConcurrentDownloads,
        maxTotal: options.maxTotalStreams
    });
    const uploadRateLimiter = new RateLimiter({
        max: pickInt(options.uploadRateLimitMax, envInt('UPLOAD_RATE_LIMIT_MAX')) || 20,
        windowMs: rateLimitWindowMs
    });
    const downloadRateLimiter = new RateLimiter({
        max: pickInt(options.downloadRateLimitMax, envInt('DOWNLOAD_RATE_LIMIT_MAX')) || 120,
        windowMs: rateLimitWindowMs
    });
    // Cheap metadata lookups (slug check, preview page, HEAD download) share one
    // budget: each of them reveals whether a guessable custom link exists.
    const lookupRateLimiter = new RateLimiter({
        max: pickInt(options.lookupRateLimitMax, envInt('LOOKUP_RATE_LIMIT_MAX')) || 120,
        windowMs: rateLimitWindowMs
    });
    const requestTimeoutMs = pickInt(options.requestTimeoutMs, envInt('REQUEST_TIMEOUT_MS')) || DEFAULT_REQUEST_TIMEOUT_MS;
    const uploadIdleTimeoutMs = pickInt(options.uploadIdleTimeoutMs, envInt('UPLOAD_IDLE_TIMEOUT_MS')) || DEFAULT_UPLOAD_IDLE_TIMEOUT_MS;
    const uploadMinBytesPerSec = pickNonNegativeInt(options.uploadMinBytesPerSec, 'UPLOAD_MIN_BYTES_PER_SEC', DEFAULT_UPLOAD_MIN_BYTES_PER_SEC);
    const uploadMinRateWindowMs = pickInt(options.uploadMinRateWindowMs, envInt('UPLOAD_MIN_RATE_WINDOW_MS')) || DEFAULT_UPLOAD_MIN_RATE_WINDOW_MS;
    const healthCacheMs = pickNonNegativeInt(options.healthCacheMs, 'HEALTH_CACHE_MS', DEFAULT_HEALTH_CACHE_MS);
    const cleanupIntervalMs = options.cleanupIntervalMs !== undefined
        ? options.cleanupIntervalMs
        : 60 * 1000;

    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
        fs.chmodSync(dataDir, 0o700);
    } catch (err) {
        console.warn(`Could not chmod data directory: ${err.code || err.message}`);
    }

    function requestFnFor(protocol) {
        if (typeof options.requestImpl === 'function') return options.requestImpl;
        return protocol === 'http:' ? http.request : https.request;
    }

    function maxEncryptedSizeFor(chunkSize) {
        return maxFileSize + Math.ceil(maxFileSize / chunkSize) * FRAME_OVERHEAD + 1024;
    }

    function isAllowedUpstreamUrl(u) {
        const protocolOk = u.protocol === 'https:' || (allowHttpUpstream && u.protocol === 'http:');
        if (!protocolOk) return false;
        if (u.username || u.password) return false;
        if (!allowHttpUpstream && u.port && u.port !== '443') return false;
        const host = u.hostname.toLowerCase();
        return allowedDownloadHosts.some((h) => host === h || host.endsWith('.' + h));
    }

    // Normalize the URL returned by tmpfiles.org after upload into the direct
    // download URL (/dl/...), enforcing protocol + host allow-list.
    function normalizeRemoteUrl(raw) {
        if (typeof raw !== 'string' || raw.length > 2048) return null;
        let u;
        try {
            u = new URL(raw);
        } catch (err) {
            return null;
        }
        if (u.protocol === 'http:' && !allowHttpUpstream) u.protocol = 'https:';
        if (!isAllowedUpstreamUrl(u)) return null;
        if (!u.pathname.startsWith('/dl/')) u.pathname = '/dl' + u.pathname;
        u.hash = '';
        return u.href;
    }

    function getBaseUrl(req) {
        if (publicBaseUrl) return publicBaseUrl;
        let protocol = req.socket && req.socket.encrypted ? 'https' : 'http';
        const peerIp = normalizeIp(req.socket && req.socket.remoteAddress);
        if (trustProxy && peerIp && isPrivateIp(peerIp)) {
            let xfp = req.headers['x-forwarded-proto'];
            if (Array.isArray(xfp)) xfp = xfp[0];
            if (typeof xfp === 'string') {
                const first = xfp.split(',')[0].trim().toLowerCase();
                if (first === 'http' || first === 'https') protocol = first;
            }
        }
        const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
        const host = hostHeader && hostHeader.length <= 255 && HOST_PATTERN.test(hostHeader)
            ? hostHeader
            : `localhost:${listenPort}`;
        return `${protocol}://${host}`;
    }

    // ----- Metadata store ---------------------------------------------------

    function getMetadataPath(id) {
        return path.join(dataDir, `${id}.json`);
    }

    // Every change to <id>.json runs under this per-id lock. "Is it expired?"
    // and the unlink that follows are separate syscalls; without the lock a
    // second claim or the cleanup could delete a record created in between.
    // Atomic within this process only: do not share data/ between instances.
    const recordLock = new KeyedLock();

    function saveFileRecord(id, record) {
        return recordLock.run(id, () => writeFileRecord(id, record));
    }

    async function writeFileRecord(id, record) {
        const finalPath = getMetadataPath(id);
        const tmpPath = path.join(dataDir, `.${id}.${crypto.randomBytes(6).toString('hex')}.tmp`);
        try {
            await fsp.writeFile(tmpPath, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
            await fsp.rename(tmpPath, finalPath);
        } catch (err) {
            await fsp.unlink(tmpPath).catch(() => {});
            throw err;
        }
    }

    // Create the record only if no live record holds this id. Used for
    // user-chosen slugs so one upload can never overwrite another's link.
    // An expired record under the same id is replaced.
    function createFileRecordExclusive(id, record) {
        return recordLock.run(id, () => claimFileRecord(id, record));
    }

    async function claimFileRecord(id, record) {
        const finalPath = getMetadataPath(id);
        const body = JSON.stringify(record, null, 2);
        const tmpPath = path.join(dataDir, `.${id}.${crypto.randomBytes(6).toString('hex')}.tmp`);
        const noHardLinks = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

        // Both variants fail with EEXIST instead of replacing the file.
        async function claim() {
            try {
                await fsp.link(tmpPath, finalPath); // atomic: readers never see partial JSON
            } catch (err) {
                if (!noHardLinks.has(err.code)) throw err;
                await fsp.writeFile(finalPath, body, { mode: 0o600, flag: 'wx' });
            }
        }

        await fsp.writeFile(tmpPath, body, { mode: 0o600, flag: 'wx' });
        try {
            for (let attempt = 0; ; attempt++) {
                try {
                    await claim();
                    return;
                } catch (err) {
                    if (err.code !== 'EEXIST') throw err;
                    if (attempt > 0 || !(await isRecordExpired(finalPath))) {
                        const conflict = new Error('Slug already in use');
                        conflict.code = 'DF_SLUG_TAKEN';
                        throw conflict;
                    }
                    await fsp.unlink(finalPath).catch(() => {});
                }
            }
        } finally {
            await fsp.unlink(tmpPath).catch(() => {});
        }
    }

    async function isRecordExpired(filePath) {
        try {
            const payload = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
            return !payload || typeof payload.expiresAt !== 'number' || Date.now() > payload.expiresAt;
        } catch (err) {
            if (err.code === 'ENOENT') return true;
            // Corrupt JSON: treat as expired only once it is clearly not a
            // write in progress.
            try {
                const st = await fsp.stat(filePath);
                return Date.now() - st.mtimeMs > 60 * 1000;
            } catch (statErr) {
                return statErr.code === 'ENOENT';
            }
        }
    }

    async function isSlugAvailable(slug) {
        try {
            await fsp.access(getMetadataPath(slug));
        } catch (err) {
            return err.code === 'ENOENT';
        }
        return isRecordExpired(getMetadataPath(slug));
    }

    async function loadFileRecord(id) {
        let text;
        try {
            text = await fsp.readFile(getMetadataPath(id), 'utf-8');
        } catch (err) {
            if (err.code !== 'ENOENT') console.error(`Failed to read metadata for ${id}: ${err.code || err.message}`);
            return { record: null, expired: false };
        }
        try {
            const payload = JSON.parse(text);
            if (!payload || typeof payload !== 'object' || typeof payload.expiresAt !== 'number'
                || typeof payload.remoteUrl !== 'string' || typeof payload.key !== 'string') {
                throw new Error('Malformed record');
            }
            // Expired records are left for the background cleanup task; the
            // expired flag lets endpoints show a dedicated message.
            const expired = Date.now() > payload.expiresAt;
            const key = Buffer.from(payload.key, 'base64');
            if (key.length !== KEY_LENGTH) throw new Error('Invalid key length');
            const record = {
                ...payload,
                key,
                originalName: sanitizeFileName(payload.originalName),
                mimeType: sanitizeMimeType(payload.mimeType),
                size: Number.isSafeInteger(payload.size) && payload.size >= 0 ? payload.size : null
            };
            if (payload.formatVersion === 2) {
                record.noncePrefix = Buffer.from(String(payload.noncePrefix || ''), 'base64');
                if (record.noncePrefix.length !== NONCE_PREFIX_LENGTH) throw new Error('Invalid nonce prefix');
                if (!isValidChunkSize(payload.chunkSize)) throw new Error('Invalid chunk size');
            } else {
                record.formatVersion = 1;
                record.iv = Buffer.from(String(payload.iv || ''), 'base64');
                if (record.iv.length !== V1_IV_LENGTH) throw new Error('Invalid IV');
            }
            return { record, expired };
        } catch (err) {
            console.error(`Failed to parse metadata for ${id}: ${err.message}`);
            return { record: null, expired: false };
        }
    }

    let cleanupRunning = false;
    async function runCleanup() {
        if (cleanupRunning) return;
        cleanupRunning = true;
        const now = Date.now();
        try {
            let files;
            try {
                files = await fsp.readdir(dataDir);
            } catch (err) {
                console.error('Failed to read data directory:', err.code || err.message);
                return;
            }
            for (const file of files) {
                const filePath = path.join(dataDir, file);
                try {
                    if (file.endsWith('.tmp')) {
                        // Leftovers of interrupted atomic writes.
                        const st = await fsp.stat(filePath);
                        if (now - st.mtimeMs > 60 * 60 * 1000) await fsp.unlink(filePath);
                        continue;
                    }
                    if (!file.endsWith('.json')) continue;
                    await recordLock.run(file.slice(0, -'.json'.length), async () => {
                        let remove = false;
                        try {
                            const payload = JSON.parse(await fsp.readFile(filePath, 'utf-8'));
                            remove = !payload || typeof payload.expiresAt !== 'number' || now > payload.expiresAt;
                        } catch (err) {
                            if (!(err instanceof SyntaxError)) throw err; // unreadable is not corrupt
                            remove = true;
                        }
                        if (remove) await fsp.unlink(filePath);
                    });
                } catch (err) {
                    if (err.code !== 'ENOENT') console.error(`TTL cleanup error for ${file}:`, err.code || err.message);
                }
            }
        } finally {
            cleanupRunning = false;
        }
    }

    // ----- Health -----------------------------------------------------------

    // A real write, because access(2) says nothing about a full disk. The
    // result is cached so that public /healthz traffic cannot hammer the disk.
    let healthProbe = null; // { at, result: Promise<boolean> }
    let dataWasWritable = true;

    async function probeDataDir() {
        const probePath = path.join(dataDir, `.healthz.${crypto.randomBytes(6).toString('hex')}.tmp`);
        let error = null;
        try {
            await fsp.writeFile(probePath, 'ok', { mode: 0o600, flag: 'wx' });
        } catch (err) {
            error = err;
        }
        await fsp.unlink(probePath).catch((err) => {
            if (!error) error = err;
        });
        if (error && dataWasWritable) console.error('Data directory is not writable:', error.code || error.message);
        if (!error && !dataWasWritable) console.log('Data directory is writable again');
        dataWasWritable = !error;
        return !error;
    }

    function isDataDirWritable() {
        const now = performance.now();
        if (!healthProbe || now - healthProbe.at >= healthCacheMs) {
            healthProbe = { at: now, result: probeDataDir() };
        }
        return healthProbe.result;
    }

    // ----- Upstream download ------------------------------------------------

    // tmpfiles.org serves downloads through a redirect / HTML page whose body
    // embeds the real file URL (/dl/<timestamp>/<id>/...). Every hop is
    // validated against the protocol + host allow-list (SSRF protection).
    function downloadFromTmpfilesStream(url, dlOptions = {}, depth = 0) {
        return new Promise((resolve, reject) => {
            if (depth > 3) {
                reject(new Error('Tmpfiles download failed: too many redirects'));
                return;
            }
            let parsed;
            try {
                parsed = new URL(url);
            } catch (err) {
                reject(new Error('Tmpfiles download failed: invalid URL'));
                return;
            }
            if (!isAllowedUpstreamUrl(parsed)) {
                reject(new Error(`Tmpfiles download failed: disallowed URL host ${parsed.hostname}`));
                return;
            }
            if (dlOptions.signal && dlOptions.signal.aborted) {
                reject(new Error('Download aborted'));
                return;
            }

            const maxBytes = dlOptions.maxBytes || maxEncryptedSizeFor(DEFAULT_CHUNK_SIZE);
            const requestFn = requestFnFor(parsed.protocol);
            let upstreamReq;
            try {
                upstreamReq = requestFn({
                    protocol: parsed.protocol,
                    hostname: parsed.hostname,
                    port: parsed.port || undefined,
                    path: parsed.pathname + parsed.search,
                    method: 'GET',
                    headers: { 'User-Agent': 'DropFile/2', Accept: '*/*' },
                    signal: dlOptions.signal
                }, (resp) => {
                    const status = resp.statusCode || 0;
                    // Never crash on a late socket error of a discarded response;
                    // consumers (pipeline / HTML reader) attach their own handlers.
                    resp.on('error', () => {});

                    if (status >= 300 && status < 400 && resp.headers.location) {
                        resp.resume();
                        let next;
                        try {
                            next = new URL(resp.headers.location, parsed).href;
                        } catch (err) {
                            reject(new Error('Tmpfiles download failed: invalid redirect'));
                            return;
                        }
                        downloadFromTmpfilesStream(next, dlOptions, depth + 1).then(resolve, reject);
                        return;
                    }

                    if (status < 200 || status >= 300) {
                        resp.resume();
                        reject(new Error(`Tmpfiles download failed: ${status}`));
                        return;
                    }

                    const contentType = String(resp.headers['content-type'] || '').toLowerCase();
                    if (contentType.includes('text/html')) {
                        const chunks = [];
                        let total = 0;
                        resp.on('data', (chunk) => {
                            total += chunk.length;
                            if (total > MAX_HTML_BYTES) {
                                resp.destroy();
                                reject(new Error('Tmpfiles download failed: download page too large'));
                                return;
                            }
                            chunks.push(chunk);
                        });
                        resp.on('error', reject);
                        resp.on('close', () => {
                            if (!resp.complete) reject(new Error('Tmpfiles download failed: incomplete download page'));
                        });
                        resp.on('end', () => {
                            const html = Buffer.concat(chunks).toString('utf-8');
                            const re = /https?:\/\/[^"'\s<>]+\/dl\/[^"'\s<>]+/gi;
                            let match;
                            while ((match = re.exec(html)) !== null) {
                                const candidate = match[0].replace(/&amp;/g, '&');
                                let candidateUrl;
                                try {
                                    candidateUrl = new URL(candidate);
                                } catch (err) {
                                    continue;
                                }
                                if (!isAllowedUpstreamUrl(candidateUrl)) continue;
                                downloadFromTmpfilesStream(candidateUrl.href, dlOptions, depth + 1).then(resolve, reject);
                                return;
                            }
                            reject(new Error('Tmpfiles download failed: could not locate direct URL in download page'));
                        });
                        return;
                    }

                    const declared = parseInt(resp.headers['content-length'], 10);
                    if (Number.isFinite(declared) && declared > maxBytes) {
                        resp.destroy();
                        reject(new Error('Tmpfiles download failed: payload too large'));
                        return;
                    }
                    const limited = createByteLimiter(maxBytes);
                    pipeline(resp, limited, () => {});
                    resolve(limited);
                });
            } catch (err) {
                reject(err);
                return;
            }
            upstreamReq.setTimeout(upstreamTimeoutMs, () => {
                upstreamReq.destroy(new Error('Upstream timeout'));
            });
            upstreamReq.on('error', reject);
            upstreamReq.end();
        });
    }

    // ----- Handlers ---------------------------------------------------------

    function handleUpload(req, res) {
        // Slot first: a client that politely retries after "busy" must not
        // burn its rate-limit budget on uploads that never started.
        const slot = limiter.acquire('upload');
        if (!slot.acquired) {
            rejectUpload(req, res, 503, 'Sunucu şu anda yoğun. Lütfen birkaç saniye sonra tekrar deneyin.', 10);
            return;
        }
        const release = slot.release;
        const rate = uploadRateLimiter.hit(getClientIp(req, trustProxy));
        if (!rate.allowed) {
            release();
            rejectUpload(req, res, 429, 'Çok fazla yükleme isteği. Lütfen daha sonra tekrar deneyin.', rate.retryAfterSeconds);
            return;
        }
        res.on('finish', release);
        res.on('close', release);
        req.on('error', release);

        let busboy;
        try {
            busboy = Busboy({
                headers: req.headers,
                // busboy emits 'limit' when the size *reaches* the limit, so
                // +1 allows files of exactly maxFileSize bytes.
                limits: { fileSize: maxFileSize + 1, files: 1, fields: 10, fieldSize: 4096 },
                defParamCharset: 'utf8'
            });
        } catch (err) {
            release();
            req.resume();
            sendJson(res, 400, {
                status: 'error',
                message: 'Geçersiz istek: multipart/form-data bekleniyor.'
            }, { Connection: 'close' });
            return;
        }

        const id = generateId();
        const key = crypto.randomBytes(KEY_LENGTH);
        let done = false;
        let fileSeen = false;
        let expireField = null;
        let customSlug = null;
        let originalName = 'file';
        let mimeType = 'application/octet-stream';
        let encryptStream = null;
        let upstreamReq = null;
        let upstreamEnded = false;
        let busboyFinished = false;
        const busboyWaiters = [];
        const stopWatching = watchUpload(req, {
            idleMs: uploadIdleTimeoutMs,
            minBytesPerSec: uploadMinBytesPerSec,
            windowMs: uploadMinRateWindowMs,
            isBackpressured: () => busboy.writableNeedDrain,
            onStall: (reason) => fail(408, reason === 'idle'
                ? 'Bağlantıdan uzun süre veri gelmediği için yükleme durduruldu.'
                : 'Bağlantı çok yavaş olduğu için yükleme durduruldu.', new Error(`Client upload ${reason}`))
        });
        res.on('close', stopWatching);

        function abortUpstream() {
            if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
        }

        function fail(status, message, logErr) {
            if (done) return;
            done = true;
            stopWatching();
            if (logErr) console.error(`Upload ${id} failed:`, logErr && logErr.message ? logErr.message : logErr);
            abortUpstream();
            if (encryptStream && !encryptStream.destroyed) {
                const abortErr = new Error('Upload aborted');
                abortErr.code = 'UPLOAD_ABORTED';
                encryptStream.destroy(abortErr);
            }
            try { req.unpipe(busboy); } catch (e) { /* ignore */ }
            req.resume(); // discard the rest of the body without buffering
            while (busboyWaiters.length) busboyWaiters.shift()();
            sendJson(res, status, { status: 'error', message }, { Connection: 'close' });
        }

        function onBusboyDone() {
            if (busboyFinished) return;
            busboyFinished = true;
            stopWatching();
            if (!done && !fileSeen) {
                fail(400, 'Yüklenecek dosya bulunamadı.');
                return;
            }
            while (busboyWaiters.length) busboyWaiters.shift()();
        }

        function waitBusboy(cb) {
            if (busboyFinished || done) cb();
            else busboyWaiters.push(cb);
        }

        function handleUpstreamResult(status, text, ttlSeconds) {
            if (done) return;
            if (!upstreamEnded) {
                fail(502, 'Dosya depolama servisine yüklenemedi.', new Error(`Early upstream response ${status}: ${text.slice(0, 500)}`));
                return;
            }
            if (status < 200 || status >= 300) {
                fail(502, 'Dosya depolama servisine yüklenemedi.', new Error(`Upstream status ${status}: ${text.slice(0, 500)}`));
                return;
            }
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch (err) {
                fail(502, 'Depolama servisinden geçersiz yanıt alındı.', new Error(`Invalid upstream JSON: ${text.slice(0, 500)}`));
                return;
            }
            const remoteUrl = normalizeRemoteUrl(parsed && parsed.data && parsed.data.url);
            if (!remoteUrl) {
                fail(502, 'Depolama servisinden geçersiz yanıt alındı.', new Error(`Rejected upstream URL: ${text.slice(0, 500)}`));
                return;
            }
            done = true;
            const now = Date.now();
            const publicId = customSlug || id;
            const record = {
                formatVersion: 2,
                algorithm: 'chacha20-poly1305-stream',
                chunkSize: encryptStream.chunkSize,
                noncePrefix: encryptStream.noncePrefix.toString('base64'),
                key: key.toString('base64'),
                size: encryptStream.bytesIn,
                originalName,
                mimeType,
                remoteUrl,
                createdAt: now,
                expiresAt: now + ttlSeconds * 1000
            };
            const save = customSlug ? createFileRecordExclusive(publicId, record) : saveFileRecord(publicId, record);
            save.then(() => {
                const base = getBaseUrl(req);
                sendJson(res, 200, {
                    status: 'success',
                    data: {
                        id: publicId,
                        directUrl: `${base}/d/${publicId}`,
                        previewUrl: `${base}/f/${publicId}`,
                        expiresIn: ttlSeconds,
                        custom: Boolean(customSlug)
                    }
                });
            }).catch((err) => {
                if (err.code === 'DF_SLUG_TAKEN') {
                    sendJson(res, 409, { status: 'error', message: 'Bu özel bağlantı zaten kullanılıyor. Başka bir ad deneyin.' });
                    return;
                }
                console.error(`Upload ${id}: failed to save metadata:`, err.code || err.message);
                sendJson(res, 500, { status: 'error', message: 'Dosya kaydı oluşturulamadı.' });
            });
        }

        function openUpstream(sink) {
            const boundary = '----DropFile' + crypto.randomBytes(16).toString('hex');
            const requestFn = requestFnFor(uploadProtocol);
            const r = requestFn({
                protocol: uploadProtocol,
                hostname: uploadHost,
                port: uploadPort,
                path: uploadPath,
                method: 'POST',
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${boundary}`,
                    'Transfer-Encoding': 'chunked',
                    'User-Agent': 'DropFile/2',
                    Accept: 'application/json'
                }
            }, (resp) => {
                const chunks = [];
                let total = 0;
                resp.on('data', (chunk) => {
                    if (total < MAX_UPSTREAM_JSON_BYTES) {
                        chunks.push(chunk);
                        total += chunk.length;
                    }
                });
                resp.on('error', (err) => fail(502, 'Dosya depolama servisine yüklenemedi.', err));
                resp.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf-8');
                    handleUpstreamResult(resp.statusCode || 0, text, sink.ttlSeconds);
                });
            });
            // The upload to the storage service runs at the client's pace, so
            // a quiet socket only counts as an upstream timeout while we are
            // waiting for the service: connecting, unflushed data or response.
            r.on('socket', (socket) => {
                const onTimeout = () => {
                    if (socket.connecting || upstreamEnded || r.writableNeedDrain) {
                        r.destroy(new Error('Upstream timeout'));
                    } else {
                        socket.setTimeout(upstreamTimeoutMs);
                    }
                };
                socket.setTimeout(upstreamTimeoutMs);
                socket.on('timeout', onTimeout);
                // The socket may go back to the keep-alive pool.
                r.on('close', () => {
                    socket.removeListener('timeout', onTimeout);
                    socket.setTimeout(0);
                });
            });
            r.on('error', (err) => {
                if (!sink.destroyed) sink.destroy(err);
                fail(502, 'Dosya depolama servisine yüklenemedi.', err);
            });
            r.on('close', () => {
                if (!upstreamEnded && !sink.destroyed) sink.destroy(new Error('Upstream connection closed'));
            });
            // Never send the user's filename upstream: random id only. This
            // removes both the filename leak and multipart header injection.
            r.write(
                `--${boundary}\r\n` +
                `Content-Disposition: form-data; name="file"; filename="${id}.enc"\r\n` +
                'Content-Type: application/octet-stream\r\n\r\n'
            );
            sink.boundary = boundary;
            return r;
        }

        function createUpstreamSink() {
            const sink = new Writable({
                write(chunk, encoding, callback) {
                    if (done) return callback(new Error('Upload aborted'));
                    try {
                        // Lazily open the upstream connection on the first
                        // encrypted bytes (only produced for non-empty input).
                        if (!upstreamReq) upstreamReq = openUpstream(sink);
                    } catch (err) {
                        return callback(err);
                    }
                    if (upstreamReq.destroyed) return callback(new Error('Upstream connection closed'));
                    if (upstreamReq.write(chunk)) callback();
                    else waitForDrain(upstreamReq, callback);
                },
                final(callback) {
                    if (!upstreamReq) {
                        const err = new Error('Empty upload');
                        err.code = 'DF_EMPTY_INPUT';
                        return callback(err);
                    }
                    // The client's "expire" field may arrive after the file
                    // part, so wait until busboy has parsed the whole form.
                    waitBusboy(() => {
                        if (done || upstreamReq.destroyed) return callback(new Error('Upload aborted'));
                        const ttlSeconds = normalizeTtlSeconds(expireField);
                        sink.ttlSeconds = ttlSeconds;
                        upstreamEnded = true;
                        upstreamReq.end(
                            `\r\n--${sink.boundary}\r\n` +
                            'Content-Disposition: form-data; name="expire"\r\n\r\n' +
                            `${mapTmpfilesExpire(ttlSeconds)}\r\n` +
                            `--${sink.boundary}--\r\n`
                        );
                        callback();
                    });
                },
                destroy(err, callback) {
                    if (err && upstreamReq && !upstreamEnded) upstreamReq.destroy();
                    callback(err);
                }
            });
            sink.ttlSeconds = DEFAULT_TTL_SECONDS;
            return sink;
        }

        busboy.on('file', (fieldName, file, info) => {
            if (done) {
                file.resume();
                return;
            }
            if (fileSeen) {
                file.resume();
                fail(400, 'Tek seferde yalnızca bir dosya yüklenebilir.');
                return;
            }
            fileSeen = true;
            originalName = sanitizeFileName(info && info.filename);
            mimeType = sanitizeMimeType(info && info.mimeType);

            file.on('limit', () => {
                fail(413, `Dosya boyutu sınırı aşıldı (en fazla ${formatBytes(maxFileSize)}).`);
            });

            encryptStream = createEncryptStream({ key, chunkSize: DEFAULT_CHUNK_SIZE });
            const sink = createUpstreamSink();
            pipeline(file, encryptStream, sink, (err) => {
                if (done) return;
                if (err) {
                    if (err.code === 'DF_EMPTY_INPUT' || !upstreamReq) {
                        fail(400, 'Boş dosya yüklenemez.');
                    } else {
                        fail(502, 'Dosya yüklenirken bir hata oluştu.', err);
                    }
                }
                // Success: the upstream response handler finishes the request.
            });
        });

        busboy.on('field', (name, value) => {
            if (name === 'expire') {
                expireField = value;
            } else if (name === 'slug') {
                const slug = normalizeSlug(value);
                if (!slug) return;
                if (!isValidSlug(slug)) {
                    fail(400, `Geçersiz özel bağlantı. ${SLUG_MIN_LENGTH}-${SLUG_MAX_LENGTH} karakter; yalnızca harf, rakam, "-" ve "_" kullanın (harf/rakamla başlayıp bitmeli).`);
                    return;
                }
                customSlug = slug;
                // Fail fast (before the whole file is streamed) when the slug
                // is visibly taken. The final claim at save time is atomic.
                isSlugAvailable(slug).then((available) => {
                    if (!available) fail(409, 'Bu özel bağlantı zaten kullanılıyor. Başka bir ad deneyin.');
                }, () => {});
            }
        });
        busboy.on('filesLimit', () => fail(400, 'Tek seferde yalnızca bir dosya yüklenebilir.'));
        busboy.on('error', (err) => fail(400, 'Geçersiz multipart isteği.', err));
        busboy.on('finish', onBusboyDone);
        busboy.on('close', onBusboyDone);

        const onClientAbort = () => {
            if (done) return;
            done = true;
            abortUpstream();
            if (encryptStream && !encryptStream.destroyed) encryptStream.destroy(new Error('Client aborted'));
            while (busboyWaiters.length) busboyWaiters.shift()();
            release();
        };
        req.on('aborted', onClientAbort);
        res.on('close', () => {
            if (!res.writableFinished) onClientAbort();
        });
        req.on('error', (err) => fail(400, 'İstek okunamadı.', err));

        req.pipe(busboy);
    }

    async function handleDownload(req, res, id) {
        const isHead = req.method === 'HEAD';
        const rate = (isHead ? lookupRateLimiter : downloadRateLimiter).hit(getClientIp(req, trustProxy));
        if (!rate.allowed) {
            sendJson(res, 429, {
                status: 'error',
                message: isHead ? TOO_MANY_LOOKUPS : 'Çok fazla indirme isteği. Lütfen daha sonra tekrar deneyin.'
            }, { 'Retry-After': String(rate.retryAfterSeconds) });
            return;
        }

        const { record, expired } = await loadFileRecord(id);
        if (expired) {
            sendJson(res, 404, { status: 'error', message: 'Bu dosyanın süresi dolmuş' });
            return;
        }
        if (!record) {
            sendJson(res, 404, { status: 'error', message: 'Dosya bulunamadı veya süresi dolmuş' });
            return;
        }

        const contentType = sanitizeMimeType(record.mimeType);
        const baseHeaders = {
            'Content-Type': contentType,
            'Content-Disposition': buildContentDisposition(record.originalName),
            'Cache-Control': 'private, no-store',
            'X-Robots-Tag': 'noindex, nofollow',
            // Always sandbox downloaded user files, even if contentType is text/html.
            ...setSecurityHeaders(null)
        };
        if (record.size != null) baseHeaders['Content-Length'] = record.size;

        if (isHead) {
            res.writeHead(200, baseHeaders);
            res.end();
            return;
        }

        const slot = limiter.acquire('download');
        if (!slot.acquired) {
            sendJson(res, 503, {
                status: 'error',
                message: 'Sunucu şu anda yoğun. Lütfen birkaç saniye sonra tekrar deneyin.'
            }, { 'Retry-After': '10' });
            return;
        }
        const release = slot.release;
        const controller = new AbortController();
        let clientGone = false;
        res.on('finish', release);
        res.on('close', () => {
            release();
            if (!res.writableFinished) {
                clientGone = true;
                controller.abort();
            }
        });

        const isV2 = record.formatVersion === 2;
        const maxBytes = isV2 ? maxEncryptedSizeFor(record.chunkSize) : maxFileSize + V1_OVERHEAD;

        let upstream;
        try {
            upstream = await downloadFromTmpfilesStream(record.remoteUrl, { maxBytes, signal: controller.signal });
        } catch (err) {
            if (!clientGone) {
                console.error(`Download ${id}: upstream fetch failed:`, err.message);
                sendJson(res, 502, { status: 'error', message: 'Şifreli dosya alınamadı.' });
            }
            return;
        }
        if (clientGone) {
            upstream.destroy();
            return;
        }

        if (!isV2) {
            // Legacy AES-256-GCM record: bounded buffer, then decrypt.
            const chunks = [];
            upstream.on('data', (chunk) => chunks.push(chunk));
            upstream.on('error', (err) => {
                if (clientGone) return;
                console.error(`Download ${id}: legacy fetch failed:`, err.message);
                sendJson(res, 502, { status: 'error', message: 'Şifreli dosya alınamadı.' });
            });
            upstream.on('end', () => {
                if (clientGone) return;
                let decrypted;
                try {
                    decrypted = decryptV1Buffer(Buffer.concat(chunks), record.key, record.iv);
                } catch (err) {
                    console.error(`Download ${id}: legacy decryption failed:`, err.message);
                    sendJson(res, 500, { status: 'error', message: 'Dosya çözülemedi.' });
                    return;
                }
                res.writeHead(200, { ...baseHeaders, 'Content-Length': decrypted.length });
                res.end(decrypted);
            });
            return;
        }

        const decryptStream = createDecryptStream({ key: record.key, expectedNoncePrefix: record.noncePrefix });
        const expectedSize = record.size;
        let written = 0;
        const responseSink = new Writable({
            write(chunk, encoding, callback) {
                if (res.destroyed) return callback(new Error('Client connection closed'));
                if (expectedSize != null && written + chunk.length > expectedSize) {
                    return callback(new Error('Decrypted size exceeds recorded size'));
                }
                // Headers go out only with the first authenticated chunk, so
                // early failures can still return a clean JSON error.
                if (!res.headersSent) res.writeHead(200, baseHeaders);
                written += chunk.length;
                if (res.write(chunk)) callback();
                else waitForDrain(res, callback);
            },
            final(callback) {
                if (!res.headersSent) return callback(new Error('Empty decrypted stream'));
                if (expectedSize != null && written !== expectedSize) {
                    return callback(new Error('Decrypted size does not match recorded size'));
                }
                res.end();
                callback();
            }
        });

        pipeline(upstream, decryptStream, responseSink, (err) => {
            if (!err) return;
            if (clientGone) return;
            console.error(`Download ${id}: stream failed:`, err.code || '', err.message);
            if (!res.headersSent) {
                const isCrypto = typeof err.code === 'string' && err.code.startsWith('DF_');
                sendJson(res, isCrypto ? 500 : 502, {
                    status: 'error',
                    message: isCrypto ? 'Dosya çözülemedi.' : 'Şifreli dosya alınamadı.'
                });
            } else {
                // Never let a partially verified stream look complete.
                res.destroy();
            }
        });
    }

    async function handlePreview(req, res, id) {
        const rate = lookupRateLimiter.hit(getClientIp(req, trustProxy));
        if (!rate.allowed) {
            renderNotFoundPage(res, {
                statusCode: 429,
                title: 'Çok Fazla İstek',
                message: TOO_MANY_LOOKUPS,
                iconName: 'timer',
                reasons: null,
                headers: { 'Retry-After': String(rate.retryAfterSeconds) }
            });
            return;
        }
        const { record, expired } = await loadFileRecord(id);
        if (expired) {
            renderNotFoundPage(res, {
                title: 'Süresi Dolmuş',
                message: 'Bu dosyanın saklama süresi dolduğu için artık erişilemez.',
                iconName: 'timer-off',
                reasons: [
                    { icon: 'clock', text: 'Seçilen saklama süresi dolmuş' },
                    { icon: 'trash-2', text: 'Şifre çözme anahtarı kısa süre içinde silinir' }
                ]
            });
            return;
        }
        if (!record) {
            renderNotFoundPage(res);
            return;
        }
        renderPreviewPage(res, id, record);
    }

    function getPublicFilePath(urlPath) {
        let decoded;
        try {
            decoded = decodeURIComponent(urlPath);
        } catch (err) {
            return null;
        }
        if (decoded.includes('\0')) return null;
        if (decoded === '/' || decoded === '') decoded = '/index.html';
        const filePath = path.resolve(path.join(publicDir, decoded));
        if (!filePath.startsWith(publicDir + path.sep)) return null;
        return filePath;
    }

    function renderStaticNotFound(res) {
        renderNotFoundPage(res, {
            title: 'Sayfa Bulunamadı',
            message: 'Aradığınız sayfa mevcut değil veya taşınmış olabilir.',
            iconName: 'compass',
            reasons: null
        });
    }

    async function serveStaticFile(req, res, filePath) {
        let stat;
        try {
            stat = await fsp.stat(filePath);
        } catch (err) {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') {
                renderStaticNotFound(res);
            } else {
                console.error('Static file error:', err.code || err.message);
                sendText(res, 500, 'Sunucu hatası');
            }
            return;
        }
        if (!stat.isFile()) {
            renderStaticNotFound(res);
            return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const headers = { 'Content-Type': contentType, ...setSecurityHeaders(contentType) };

        if (path.basename(filePath) === 'index.html') {
            // Inject absolute Open Graph URLs (crawlers don't run JS).
            let html;
            try {
                html = await fsp.readFile(filePath, 'utf-8');
            } catch (err) {
                console.error('Static file error:', err.code || err.message);
                sendText(res, 500, 'Sunucu hatası');
                return;
            }
            const base = escapeHtml(getBaseUrl(req));
            html = html
                .replace(/\{\{OG_URL\}\}/g, base + '/')
                .replace(/\{\{OG_IMAGE\}\}/g, base + '/preview.png');
            sendHtml(res, 200, html, { 'Cache-Control': 'no-cache' });
            return;
        }

        headers['Content-Length'] = stat.size;
        // Vendored files carry their version in the name and never change.
        const versioned = filePath.startsWith(path.join(publicDir, 'vendor') + path.sep) && (ext === '.js' || ext === '.woff2');
        headers['Cache-Control'] = versioned
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=3600';
        if (req.method === 'HEAD') {
            res.writeHead(200, headers);
            res.end();
            return;
        }
        res.writeHead(200, headers);
        pipeline(fs.createReadStream(filePath), res, (err) => {
            if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
                console.error('Static stream error:', err.code || err.message);
            }
        });
    }

    function methodNotAllowed(res, allow) {
        sendText(res, 405, 'Method Not Allowed', { Allow: allow });
    }

    async function handleSlugCheck(req, res, rawSlug) {
        const rate = lookupRateLimiter.hit(getClientIp(req, trustProxy));
        if (!rate.allowed) {
            sendJson(res, 429, { status: 'error', message: TOO_MANY_LOOKUPS }, { 'Retry-After': String(rate.retryAfterSeconds) });
            return;
        }
        let slug;
        try {
            slug = normalizeSlug(decodeURIComponent(rawSlug));
        } catch (err) {
            slug = '';
        }
        if (!isValidSlug(slug)) {
            sendJson(res, 200, { status: 'success', data: { slug, valid: false, available: false } });
            return;
        }
        const available = await isSlugAvailable(slug);
        sendJson(res, 200, { status: 'success', data: { slug, valid: true, available } });
    }

    const slugCheckRe = /^\/api\/slug\/([^/]{1,200})$/;
    const downloadRe = new RegExp(`^/(?:d|api/download)/(${ID_PATTERN})$`);
    const previewRe = new RegExp(`^/f/(${ID_PATTERN})$`);

    async function handleRequest(req, res) {
        let urlPath;
        try {
            urlPath = new URL(req.url, 'http://localhost').pathname;
        } catch (err) {
            sendText(res, 400, 'Bad Request');
            return;
        }
        const method = req.method;

        if (urlPath === '/healthz') {
            if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
            const writable = await isDataDirWritable();
            sendJson(res, writable ? 200 : 503, {
                status: writable ? 'ok' : 'error',
                checks: { data: writable ? 'ok' : 'not_writable' }
            });
            return;
        }

        if (urlPath === '/api/upload') {
            if (method !== 'POST') return methodNotAllowed(res, 'POST');
            handleUpload(req, res);
            return;
        }

        const slugMatch = slugCheckRe.exec(urlPath);
        if (slugMatch) {
            if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
            await handleSlugCheck(req, res, slugMatch[1]);
            return;
        }

        const downloadMatch = downloadRe.exec(urlPath);
        if (downloadMatch) {
            if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
            await handleDownload(req, res, downloadMatch[1]);
            return;
        }

        const previewMatch = previewRe.exec(urlPath);
        if (previewMatch) {
            if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
            await handlePreview(req, res, previewMatch[1]);
            return;
        }

        if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');

        const filePath = getPublicFilePath(urlPath);
        if (!filePath) {
            sendText(res, 403, 'Forbidden');
            return;
        }
        await serveStaticFile(req, res, filePath);
    }

    const server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
            console.error('Unhandled request error:', err);
            if (!res.headersSent) sendJson(res, 500, { status: 'error', message: 'Sunucu hatası' });
            else res.destroy();
        });
    });

    server.requestTimeout = requestTimeoutMs;
    server.headersTimeout = Math.min(HEADERS_TIMEOUT_MS, requestTimeoutMs);

    server.cleanupTimer = null;
    if (Number.isInteger(cleanupIntervalMs) && cleanupIntervalMs > 0) {
        server.on('listening', () => {
            if (server.cleanupTimer) return;
            server.cleanupTimer = setInterval(() => {
                runCleanup().catch((err) => console.error('TTL cleanup failed:', err));
            }, cleanupIntervalMs);
            server.cleanupTimer.unref();
        });
    }
    server.on('close', () => {
        if (server.cleanupTimer) clearInterval(server.cleanupTimer);
        server.cleanupTimer = null;
    });

    server.app = {
        config: {
            dataDir,
            publicDir,
            maxFileSize,
            uploadHost,
            uploadPort,
            uploadPath,
            uploadProtocol,
            allowedDownloadHosts,
            trustProxy,
            publicBaseUrl,
            upstreamTimeoutMs,
            requestTimeoutMs,
            uploadIdleTimeoutMs,
            uploadMinBytesPerSec,
            uploadMinRateWindowMs
        },
        limiter,
        uploadRateLimiter,
        downloadRateLimiter,
        lookupRateLimiter,
        runCleanup,
        loadFileRecord,
        saveFileRecord,
        createFileRecordExclusive,
        isSlugAvailable,
        downloadFromTmpfilesStream,
        getBaseUrl
    };

    return server;
}

module.exports = {
    createAppServer,
    escapeHtml,
    sanitizeMimeType,
    sanitizeFileName,
    buildContentDisposition,
    normalizeTtlSeconds,
    mapTmpfilesExpire,
    setSecurityHeaders,
    formatBytes,
    isValidSlug,
    normalizeSlug,
    MIN_TTL_SECONDS,
    MAX_TTL_SECONDS,
    DEFAULT_TTL_SECONDS
};

if (require.main === module) {
    const server = createAppServer();
    server.listen(PORT, '0.0.0.0', () => {
        console.log(`Server is running at http://localhost:${PORT}`);
    });

    let shuttingDown = false;
    const shutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`${signal} received, shutting down gracefully...`);
        if (server.cleanupTimer) clearInterval(server.cleanupTimer);
        server.cleanupTimer = null;
        server.close((err) => {
            if (err) console.error('Error during shutdown:', err);
            process.exit(err ? 1 : 0);
        });
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
        setTimeout(() => {
            console.error('Forcing shutdown after timeout');
            process.exit(1);
        }, 10000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}
