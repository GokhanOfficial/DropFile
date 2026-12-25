'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createAppServer } = require('../server');

const host = '127.0.0.1';
const boundary = 'DropFileTestBoundary';
const formHeaders = { 'Content-Type': `multipart/form-data; boundary=${boundary}` };
const filename = 'gizli-maas-bordrosu.pdf';
const chunkSize = 65536;
const largeFile = crypto.createHash('shake256', { outputLength: 300 * 1024 }).update('test pdf').digest();

function filePart(data, disposition = `filename="${filename}"`, mime = 'application/pdf') {
    return Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; ${disposition}\r\n` +
            `Content-Type: ${mime}\r\n\r\n`),
        data, Buffer.from('\r\n')
    ]);
}

function expirePart(seconds) {
    return Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="expire"\r\n\r\n${seconds}\r\n`);
}

function form(...parts) {
    return Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]);
}

// Decode the mock's raw multipart bytes independently of the application's parser.
function parseUpload(req, raw) {
    const marker = '--' + req.headers['content-type'].split('boundary=')[1];
    const parts = raw.toString('latin1').split(marker);
    assert.equal(parts.shift(), '');
    assert.equal(parts.pop(), '--\r\n');
    const fields = {};
    for (const part of parts) {
        const split = part.indexOf('\r\n\r\n');
        assert.ok(split > 0 && part.endsWith('\r\n'));
        const headers = part.slice(0, split);
        const name = headers.match(/; name="([^"]+)"/)[1];
        assert.equal(fields[name], undefined);
        fields[name] = { headers, value: Buffer.from(part.slice(split + 4, -2), 'latin1') };
    }
    return fields;
}

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function close(server) {
    return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    });
}

function startRequest(port, url, { method = 'GET', headers = {}, onData } = {}) {
    const req = http.request({ host, port, path: url, method, headers, agent: false });
    const response = new Promise((resolve, reject) => {
        req.on('error', reject);
        req.on('response', res => {
            const chunks = [];
            res.on('data', chunk => {
                chunks.push(chunk);
                onData?.(chunk);
            });
            res.on('error', err => {
                if (err.code !== 'ECONNRESET') reject(err);
            });
            res.on('close', () => resolve({
                status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks),
                complete: res.complete, aborted: res.aborted
            }));
        });
    });
    return { req, response };
}

function check(result, status = 200) {
    assert.equal(result.status, status);
    assert.equal(result.complete, true);
    return result;
}

function json(result, status = 200) {
    check(result, status);
    assert.match(result.headers['content-type'], /^application\/json\b/);
    return JSON.parse(result.body);
}

async function setup(t, options = {}) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dropfile-test-'));
    const started = Promise.withResolvers();
    const closed = Promise.withResolvers();
    const mock = {
        calls: [], uploads: [], downloads: [], blocked: [],
        started: started.promise, closed: closed.promise,
        download(req, res) {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end(mock.blob);
        },
        respond(res) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'success', data: { url: mock.url + '/stored' } }));
        }
    };
    const upstream = http.createServer((req, res) => {
        req.on('error', () => {}); // The application deliberately aborts oversized uploads.
        if (req.method === 'GET') {
            mock.downloads.push(req.url);
            mock.download(req, res);
            return;
        }
        const chunks = [];
        req.on('data', chunk => {
            chunks.push(chunk);
            started.resolve();
        });
        req.on('close', () => closed.resolve(req.complete));
        req.on('end', () => {
            try {
                const raw = Buffer.concat(chunks);
                const fields = parseUpload(req, raw);
                mock.blob = fields.file.value;
                mock.uploads.push({ fields, raw, headers: req.headers });
                mock.respond(res);
            } catch (err) {
                mock.parseError = err;
                res.writeHead(400).end();
            }
        });
    });
    let server;
    t.after(async () => {
        if (server) await close(server);
        await close(upstream);
        await fs.rm(dataDir, { recursive: true, force: true });
        assert.ifError(mock.parseError);
        assert.deepEqual(mock.blocked, [], 'An unapproved request reached the HTTP transport');
    });
    const uploadPort = await listen(upstream);
    mock.url = `http://${host}:${uploadPort}`;
    server = createAppServer({
        dataDir, cleanupIntervalMs: 0, publicBaseUrl: null, trustProxy: false, port: 9392,
        allowHttpUpstream: true, uploadProtocol: 'http:', uploadHost: host, uploadPort,
        allowedDownloadHosts: [host], upstreamTimeoutMs: 5000,
        maxFileSize: 1024 * 1024, maxConcurrentUploads: 4, maxConcurrentDownloads: 4,
        maxTotalStreams: 8, uploadRateLimitMax: 20, downloadRateLimitMax: 20, rateLimitWindowMs: 60000,
        healthCacheMs: 0,
        // Also fail if a regression would let an off-server redirect reach the network.
        requestImpl(config, callback) {
            mock.calls.push(config.method);
            if (config.protocol !== 'http:' || config.hostname !== host || Number(config.port) !== uploadPort) {
                mock.blocked.push(config.hostname);
                throw new Error('Only the local mock is allowed');
            }
            return http.request(config, callback);
        },
        ...options
    });
    const port = await listen(server);
    function request(url, opts = {}) {
        const { req, response } = startRequest(port, url, opts);
        req.end(opts.body);
        return response;
    }
    function post(body, headers = formHeaders) {
        return request('/api/upload', { method: 'POST', headers, body });
    }
    async function upload(data = largeFile) {
        const result = json(await post(form(filePart(data))));
        return result.data.id;
    }
    function pendingUpload() {
        const { req, response } = startRequest(port, '/api/upload', { method: 'POST', headers: formHeaders });
        // Leave the file part open until the mock has seen real ciphertext/header bytes.
        const part = filePart(Buffer.alloc(2048, 1));
        req.write(part.subarray(0, -2));
        function finish(extra = 0) {
            req.end(Buffer.concat([Buffer.alloc(extra, 2), Buffer.from(`\r\n--${boundary}--\r\n`)]));
            return response;
        }
        return { req, response, finish };
    }
    return { request, post, upload, pendingUpload, mock, dataDir, port, server, app: server.app };
}

function httpTest(name, run, options) {
    test(name, { timeout: 10000 }, async t => run(await setup(t, options)));
}

for (const order of ['before', 'after']) {
    httpTest(`DF02 upload and both download routes with expire ${order} file`, async ({ post, request, mock }) => {
        const file = filePart(largeFile);
        const expire = expirePart(43200);
        const uploaded = json(await post(order === 'before' ? form(expire, file) : form(file, expire)));
        const { id, expiresIn } = uploaded.data;
        assert.match(id, /^[\w-]+$/);
        assert.equal(expiresIn, 43200);
        assert.equal(mock.uploads.length, 1);
        const { fields, headers, raw } = mock.uploads[0];
        assert.equal(headers['transfer-encoding'], 'chunked');
        assert.ok(fields.file.headers.includes(`filename="${id}.enc"`));
        assert.equal(raw.includes(filename), false);
        assert.equal(JSON.stringify(headers).includes(filename), false);
        assert.equal(fields.expire.value.toString(), '86400');
        assert.equal(mock.blob.toString('ascii', 0, 4), 'DF02');
        assert.equal(mock.blob.includes(largeFile.subarray(0, 64)), false);

        const head = check(await request('/d/' + id, { method: 'HEAD' }));
        assert.equal(head.headers['content-length'], String(largeFile.length));
        assert.equal(head.headers['content-type'], 'application/pdf');
        assert.ok(head.headers['content-disposition'].startsWith(`attachment; filename="${filename}"`));
        assert.equal(head.body.length, 0);
        assert.deepEqual(mock.downloads, []);
        for (const route of ['/d/', '/api/download/']) {
            const result = check(await request(route + id));
            assert.deepEqual(result.body, largeFile);
        }
    });
}

httpTest('legacy metadata without formatVersion downloads AES-256-GCM v1', async ({ request, dataDir, mock }) => {
    const key = Buffer.alloc(32, 7);
    const iv = Buffer.alloc(16, 5);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(largeFile), cipher.final()]);
    mock.blob = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    await fs.writeFile(path.join(dataDir, 'legacy.json'), JSON.stringify({
        originalName: filename, size: largeFile.length, mimeType: 'application/pdf',
        key: key.toString('base64'), iv: iv.toString('base64'), remoteUrl: mock.url + '/dl/old',
        expiresAt: Date.now() + 60000
    }));
    assert.deepEqual(check(await request('/d/legacy')).body, largeFile);
    assert.deepEqual(mock.downloads, ['/dl/old']);
});

for (const size of [4095, 4096, 4097, 6144]) {
    httpTest(`4096 byte upload limit with ${size} bytes`, async ({ post, request, pendingUpload, mock, dataDir }) => {
        if (size <= 4096) {
            const input = largeFile.subarray(0, size);
            const { data } = json(await post(form(filePart(input))));
            assert.deepEqual(check(await request('/d/' + data.id)).body, input);
        } else {
            if (size === 6144) {
                const pending = pendingUpload();
                await mock.started;
                check(await pending.finish(size - 2048), 413);
                assert.equal(await mock.closed, false);
            } else {
                check(await post(form(filePart(Buffer.alloc(size)))), 413);
            }
            assert.equal(mock.uploads.length, 0);
            assert.deepEqual(await fs.readdir(dataDir), []);
        }
    }, { maxFileSize: 4096 });
}

for (const [name, body, headers] of [
    ['missing Content-Type', Buffer.from('bad'), {}],
    ['JSON', Buffer.from('{}'), { 'Content-Type': 'application/json' }],
    ['empty file', form(filePart(Buffer.alloc(0)))],
    ['no file', form(expirePart(3600))]
]) {
    httpTest(`rejects ${name} before contacting the upstream and stays healthy`, async ({ post, request, mock }) => {
        check(await post(body, headers), 400);
        assert.deepEqual(mock.calls, []);
        assert.equal(json(await request('/healthz')).status, 'ok');
    });
}

httpTest('two files in one request are rejected', async ({ post, mock, dataDir }) => {
    const part = filePart(Buffer.of(42));
    check(await post(form(part, part)), 400);
    assert.equal(mock.uploads.length, 0);
    assert.deepEqual(await fs.readdir(dataDir), []);
});

const unsafeName = 'a"><img src=x onerror=1>\r\nX-Evil: 1';
const unsafeType = 'text/html"><script>alert(1)</script>';

function assertSafeScripts(headers) {
    const directives = headers['content-security-policy'].split(';').map(s => s.trim());
    const script = directives.find(d => d.startsWith('script-src '));
    assert.ok(script);
    assert.doesNotMatch(script, /'unsafe-inline'/i);
}

httpTest('malicious upload metadata is escaped in HTML and safe in download headers', async ({ request, post }) => {
    // filename* carries literal quotes and CRLF through a valid multipart header.
    const disposition = "filename*=UTF-8''" + encodeURIComponent(unsafeName);
    const input = Buffer.from('payload');
    const { data } = json(await post(form(filePart(input, disposition, unsafeType))));
    const preview = check(await request('/f/' + data.id));
    const html = preview.body.toString();
    assert.doesNotMatch(html, /<script>|<img\b/i);
    assert.match(html, /a&quot;&gt;&lt;img src=x onerror=1&gt; X-Evil: 1/);
    assertSafeScripts(preview.headers);

    const download = check(await request('/d/' + data.id));
    assert.deepEqual(download.body, input);
    assert.equal(download.headers['x-evil'], undefined);
    assert.match(download.headers['content-disposition'], /^attachment; filename="[^"]+"/);
    assert.doesNotMatch(download.headers['content-disposition'], /[\r\n]|%0[ad]/i);
    // Busboy normalizes malformed multipart Content-Type headers to text/plain;
    // either way the XSS payload is never preserved and downloads are sandboxed.
    assert.ok(
        download.headers['content-type'] === 'text/plain' || download.headers['content-type'] === 'application/octet-stream',
        `unexpected content-type: ${download.headers['content-type']}`
    );
    assert.equal(download.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'; sandbox");
});

httpTest('text/html uploads always receive sandbox CSP on download', async ({ post, request }) => {
    const { data } = json(await post(form(filePart(Buffer.from('<h1>hi</h1>'), 'filename="page.html"', 'text/html'))));
    const download = check(await request('/d/' + data.id));
    assert.equal(download.headers['content-type'], 'text/html');
    assert.equal(download.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'; sandbox");
});

httpTest('unsafe stored MIME and filename are sanitized when loading existing records', async ({ upload, request, dataDir }) => {
    const id = await upload();
    const file = path.join(dataDir, id + '.json');
    const record = JSON.parse(await fs.readFile(file));
    await fs.writeFile(file, JSON.stringify({ ...record, originalName: unsafeName, mimeType: unsafeType }));
    const preview = check(await request('/f/' + id));
    assert.doesNotMatch(preview.body.toString(), /<script>|<img\b/i);
    assert.match(preview.body.toString(), /&lt;img src=x onerror=1&gt;/);
    assert.match(preview.body.toString(), /application\/octet-stream/);
    const result = check(await request('/d/' + id));
    assert.equal(result.headers['content-type'], 'application/octet-stream');
    assert.equal(result.headers['x-evil'], undefined);
    assert.doesNotMatch(result.headers['content-disposition'], /[\r\n]|%0[ad]/i);
});

httpTest('invalid Host and forwarded protocol fall back to local Open Graph URLs', async ({ request }) => {
    const response = check(await request('/', { headers: {
        Host: 'evil.com"><script>alert(1)</script>',
        'X-Forwarded-Proto': 'https"><svg onload=1>'
    } }));
    const html = response.body.toString();
    assert.doesNotMatch(html, /evil\.com|<script>alert|<svg onload=1>/i);
    assert.ok(html.includes('property="og:url" content="http://localhost:9392/"'));
    assert.ok(html.includes('property="og:image" content="http://localhost:9392/preview.png"'));
    assertSafeScripts(response.headers);
}, { trustProxy: true });

httpTest('a redirect outside the allowlist is rejected before a second request', async ({ upload, request, mock }) => {
    const id = await upload();
    mock.download = (req, res) => res.writeHead(302, { Location: 'https://127.0.0.2/secret' }).end();
    check(await request('/d/' + id), 502);
    assert.deepEqual(mock.calls, ['POST', 'GET']);
});

httpTest('a self-referencing HTML download page stops at the depth limit', async ({ upload, request, mock }) => {
    const id = await upload();
    mock.download = (req, res) => {
        if (mock.downloads.length > 4) return res.writeHead(508).end();
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<a href="${mock.url}${req.url}">loop</a>`);
    };
    check(await request('/d/' + id), 502);
    assert.deepEqual(mock.downloads, Array(4).fill('/dl/stored'));
});

httpTest('valid redirect to HTML resolves the direct encrypted download', async ({ upload, request, mock }) => {
    const id = await upload();
    const serveFile = mock.download;
    mock.download = (req, res) => {
        if (req.url === '/dl/stored') return res.writeHead(302, { Location: '/page' }).end();
        if (req.url === '/page') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(`<a href="${mock.url}/dl/file?a=1&amp;b=2">download</a>`);
        }
        serveFile(req, res);
    };
    assert.deepEqual(check(await request('/d/' + id)).body, largeFile);
    assert.deepEqual(mock.downloads, ['/dl/stored', '/page', '/dl/file?a=1&b=2']);
});

httpTest('corrupt first DF02 frame produces a JSON error before any file bytes', async ({ upload, request, mock }) => {
    const id = await upload();
    mock.blob[16 + 5] ^= 1;
    const result = await request('/d/' + id);
    assert.equal(json(result, 500).status, 'error');
    assert.equal(result.headers['content-disposition'], undefined);
});

httpTest('corrupt middle DF02 frame breaks the response after the verified prefix', async ({ upload, request, mock, app }) => {
    const id = await upload();
    const second = 16 + 5 + chunkSize + 16;
    mock.blob[second + 5] ^= 1;
    // Release the corrupt frame only after the client has received the first one.
    const received = Promise.withResolvers();
    mock.download = (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(mock.blob.subarray(0, second));
        received.promise.then(() => res.end(mock.blob.subarray(second)));
    };
    let length = 0;
    const result = await request('/d/' + id, {
        onData(chunk) {
            length += chunk.length;
            if (length >= chunkSize) received.resolve();
        }
    });
    assert.equal(result.status, 200);
    assert.equal(result.complete, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.body, largeFile.subarray(0, chunkSize));
    assert.equal(app.limiter.stats().downloads, 0);
});

httpTest('upload TTL is capped at 48 hours locally and upstream', async ({ post, mock }) => {
    const body = form(filePart(Buffer.of(42)), expirePart(999999999));
    assert.equal(json(await post(body)).data.expiresIn, 172800);
    assert.equal(mock.uploads[0].fields.expire.value.toString(), '172800');
});

httpTest('cleanup removes expired and corrupt metadata and preserves a live download', async ({ upload, request, dataDir, app }) => {
    const id = await upload();
    const valid = await fs.readFile(path.join(dataDir, id + '.json'));
    const expired = { ...JSON.parse(valid), expiresAt: Date.now() - 1 };
    await fs.writeFile(path.join(dataDir, 'expired.json'), JSON.stringify(expired));
    await fs.writeFile(path.join(dataDir, 'broken.json'), '{');
    check(await request('/d/expired'), 404);
    await app.runCleanup();
    assert.deepEqual(await fs.readdir(dataDir), [id + '.json']);
    assert.deepEqual(await fs.readFile(path.join(dataDir, id + '.json')), valid);
    assert.deepEqual(check(await request('/d/' + id)).body, largeFile);
});

httpTest('health and index support HEAD without a body', async ({ request }) => {
    assert.equal(json(await request('/healthz')).status, 'ok');
    for (const route of ['/healthz', '/']) {
        assert.equal(check(await request(route, { method: 'HEAD' })).body.length, 0);
    }
});

httpTest('static directory and traversal requests cannot expose server files', async ({ request }) => {
    check(await request('/css'), 404);
    for (const url of ['/../server.js', '/%2e%2e/server.js', '/..%2fserver.js']) {
        const response = await request(url);
        assert.ok([403, 404].includes(response.status), `${url}: ${response.status}`);
    }
});

for (const outcome of ['finish', 'abort']) {
    httpTest(`upload cap returns 503 and frees its slot on ${outcome}`, async ({ pendingUpload, post, mock, app }) => {
        const pending = pendingUpload();
        await mock.started;
        const body = form(filePart(Buffer.of(42)));
        const blocked = check(await post(body), 503);
        assert.ok(Number(blocked.headers['retry-after']) >= 1);
        assert.deepEqual(mock.calls, ['POST']);
        if (outcome === 'finish') {
            check(await pending.finish());
        } else {
            const reset = assert.rejects(pending.response, { code: 'ECONNRESET' });
            pending.req.destroy();
            await reset;
            assert.equal(await mock.closed, false);
        }
        assert.equal(app.limiter.stats().uploads, 0);
        check(await post(body));
        assert.equal(app.limiter.stats().uploads, 0);
    }, { maxConcurrentUploads: 1 });
}

httpTest('the third upload in a two-request window returns 429 and Retry-After', async ({ post, mock }) => {
    const body = form(filePart(Buffer.of(42)));
    check(await post(body));
    check(await post(body));
    const blocked = check(await post(body), 429);
    assert.ok(Number(blocked.headers['retry-after']) >= 1);
    assert.deepEqual(mock.calls, ['POST', 'POST']);
}, { uploadRateLimitMax: 2 });

// ---------------------------------------------------------------------------
// Custom links (slug)
// ---------------------------------------------------------------------------

function slugPart(slug) {
    return Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="slug"\r\n\r\n${slug}\r\n`);
}

for (const order of ['before', 'after']) {
    httpTest(`custom slug ${order} file is used for both routes`, async ({ post, request, mock }) => {
        const file = filePart(largeFile);
        const slug = slugPart('Rapor_2026-final');
        const { data } = json(await post(order === 'before' ? form(slug, file) : form(file, slug)));
        assert.equal(data.id, 'Rapor_2026-final');
        assert.equal(data.custom, true);
        assert.match(data.directUrl, /\/d\/Rapor_2026-final$/);
        assert.match(data.previewUrl, /\/f\/Rapor_2026-final$/);
        // The upstream never learns the slug either.
        assert.equal(mock.uploads[0].raw.includes('Rapor_2026-final'), false);
        assert.deepEqual(check(await request('/d/Rapor_2026-final')).body, largeFile);
        check(await request('/f/Rapor_2026-final'));
    });
}

httpTest('empty slug field falls back to a random id', async ({ post }) => {
    const { data } = json(await post(form(slugPart('   '), filePart(Buffer.from('x')))));
    assert.equal(data.custom, false);
    assert.match(data.id, /^[\w-]{16}$/);
});

for (const bad of ['ab', '-start', 'end_', 'has space', 'ümlaut', 'a/b', 'x'.repeat(65), '../etc']) {
    httpTest(`invalid slug ${JSON.stringify(bad).slice(0, 20)} is rejected before contacting the upstream`, async ({ post, mock, dataDir }) => {
        const result = json(await post(form(slugPart(bad), filePart(largeFile))), 400);
        assert.equal(result.status, 'error');
        assert.deepEqual(mock.calls, []);
        assert.deepEqual(await fs.readdir(dataDir), []);
    });
}

// The mock upstream always serves the latest blob, so these tests check the
// stored record (its key) rather than downloading.
httpTest('a taken slug is rejected with 409 and never overwrites the existing record', async ({ post, dataDir }) => {
    json(await post(form(slugPart('paylasim'), filePart(Buffer.from('first file')))));
    const file = path.join(dataDir, 'paylasim.json');
    const before = await fs.readFile(file, 'utf-8');
    const second = json(await post(form(slugPart('paylasim'), filePart(Buffer.from('second file')))), 409);
    assert.match(second.message, /kullanılıyor/);
    assert.equal(await fs.readFile(file, 'utf-8'), before);
    assert.deepEqual(await fs.readdir(dataDir), ['paylasim.json']);
});

httpTest('concurrent uploads with the same slug: exactly one wins', async ({ post, dataDir }) => {
    const bodies = ['a', 'bb', 'ccc'];
    const results = await Promise.all(bodies.map(b => post(form(filePart(Buffer.from(b)), slugPart('yaris')))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409]);
    const winner = bodies[results.findIndex(r => r.status === 200)];
    const record = JSON.parse(await fs.readFile(path.join(dataDir, 'yaris.json'), 'utf-8'));
    assert.equal(record.size, winner.length);
    assert.deepEqual(await fs.readdir(dataDir), ['yaris.json']); // no tmp leftovers
});

httpTest('an expired record no longer blocks its slug', async ({ post, request, dataDir }) => {
    json(await post(form(slugPart('eski-link'), filePart(Buffer.from('old')))));
    const file = path.join(dataDir, 'eski-link.json');
    const record = JSON.parse(await fs.readFile(file));
    await fs.writeFile(file, JSON.stringify({ ...record, expiresAt: Date.now() - 1000 }));
    const fresh = Buffer.from('new');
    json(await post(form(slugPart('eski-link'), filePart(fresh))));
    assert.deepEqual(check(await request('/d/eski-link')).body, fresh);
});

httpTest('slug availability endpoint', async ({ post, request }) => {
    json(await post(form(slugPart('dolu'), filePart(Buffer.from('x')))));
    assert.deepEqual(json(await request('/api/slug/bos-link')).data, { slug: 'bos-link', valid: true, available: true });
    assert.deepEqual(json(await request('/api/slug/dolu')).data, { slug: 'dolu', valid: true, available: false });
    assert.equal(json(await request('/api/slug/a')).data.valid, false);
    assert.equal(json(await request('/api/slug/%C3%BC%C3%BC%C3%BC')).data.valid, false);
    assert.equal(json(await request('/api/slug/%E0%A4%A')).data.valid, false);
    check(await request('/api/slug/dolu', { method: 'POST' }), 405);
});

// ---------------------------------------------------------------------------
// Slug races
// ---------------------------------------------------------------------------

function storedRecord(marker, expiresAt) {
    return { formatVersion: 2, remoteUrl: 'http://127.0.0.1/x', key: marker, expiresAt };
}

// Hold back the result of the n-th read of `file` by delays[n] ms (cycling), so
// that a slow reader acts on an expired record after a fast one replaced it.
// Equal delays would keep the racers in lockstep and hide the bug.
function staggerReads(t, file, delays) {
    const original = fs.readFile;
    let n = 0;
    const mocked = t.mock.method(fs, 'readFile', async (target, ...args) => {
        const delay = target === file ? delays[n++ % delays.length] : 0;
        const result = await original(target, ...args);
        if (delay) await sleep(delay);
        return result;
    });
    return () => mocked.mock.restore();
}

test('concurrent claims of an expired slug: exactly one wins and its record survives', async t => {
    const { app, dataDir } = await setup(t);
    const file = path.join(dataDir, 'eski.json');
    const live = Date.now() + 60000;
    for (const delays of [[40, 0], [30, 20, 10, 0], [0, 15, 30, 45]]) {
        await fs.writeFile(file, JSON.stringify(storedRecord('old', 1)));
        const restore = staggerReads(t, file, delays);
        const names = Array.from({ length: 4 }, (_, i) => `${delays}#${i}`);
        const outcomes = await Promise.allSettled(names.map(n => app.createFileRecordExclusive('eski', storedRecord(n, live))));
        restore();
        const winners = names.filter((_, i) => outcomes[i].status === 'fulfilled');
        assert.equal(winners.length, 1);
        for (const o of outcomes) if (o.status === 'rejected') assert.equal(o.reason.code, 'DF_SLUG_TAKEN');
        assert.equal(JSON.parse(await fs.readFile(file, 'utf-8')).key, winners[0]);
        assert.deepEqual(await fs.readdir(dataDir), ['eski.json']);
    }
});

test('concurrent uploads over HTTP to an expired slug: exactly one gets the link', async t => {
    const { post, dataDir } = await setup(t);
    const file = path.join(dataDir, 'eski.json');
    await fs.writeFile(file, JSON.stringify(storedRecord('old', 1)));
    staggerReads(t, file, [0, 40, 80, 120]);
    const bodies = ['a', 'bb', 'ccc', 'dddd'];
    const results = await Promise.all(bodies.map(b => post(form(filePart(Buffer.from(b)), slugPart('eski')))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409, 409]);
    const winner = bodies[results.findIndex(r => r.status === 200)];
    assert.equal(JSON.parse(await fs.readFile(file, 'utf-8')).size, winner.length);
});

test('cleanup never deletes a record that replaced the expired one it looked at', async t => {
    const { app, dataDir } = await setup(t);
    const file = path.join(dataDir, 'eski.json');
    await fs.writeFile(file, JSON.stringify(storedRecord('old', 1)));
    staggerReads(t, file, [60, 0]);
    const cleanup = app.runCleanup();
    await sleep(20); // cleanup has read the expired record but not deleted it yet
    await app.createFileRecordExclusive('eski', storedRecord('new', Date.now() + 60000));
    await cleanup;
    assert.equal(JSON.parse(await fs.readFile(file, 'utf-8')).key, 'new');
});

// ---------------------------------------------------------------------------
// Timeouts and slow clients
// ---------------------------------------------------------------------------

test('request timeout defaults to 30 minutes and follows REQUEST_TIMEOUT_MS', async t => {
    const { server } = await setup(t);
    assert.equal(server.requestTimeout, 30 * 60 * 1000);
    assert.equal(server.headersTimeout, 30000);
    process.env.REQUEST_TIMEOUT_MS = '7200000';
    t.after(() => { delete process.env.REQUEST_TIMEOUT_MS; });
    const other = await setup(t);
    assert.equal(other.server.requestTimeout, 7200000);
});

httpTest('an idle upload is stopped with 408 and frees its slot', async ({ pendingUpload, mock, app, dataDir }) => {
    const pending = pendingUpload();
    const result = await pending.response;
    assert.match(json(result, 408).message, /veri gelmediği/);
    assert.equal(await mock.closed, false);
    assert.equal(app.limiter.stats().uploads, 0);
    assert.deepEqual(await fs.readdir(dataDir), []);
}, { uploadIdleTimeoutMs: 150 });

httpTest('a trickling upload below the minimum speed is stopped with 408', async ({ pendingUpload, app }) => {
    const pending = pendingUpload();
    const trickle = setInterval(() => pending.req.write('x'), 20); // never idle, ~50 B/s
    try {
        assert.match(json(await pending.response, 408).message, /çok yavaş/);
    } finally {
        clearInterval(trickle);
    }
    assert.equal(app.limiter.stats().uploads, 0);
}, { uploadIdleTimeoutMs: 5000, uploadMinRateWindowMs: 300, uploadMinBytesPerSec: 100000 });

httpTest('a client pause longer than the upstream timeout does not fail the upload', async ({ pendingUpload, request, mock }) => {
    const pending = pendingUpload();
    await mock.started;
    await sleep(500);
    const { data } = json(await pending.finish());
    assert.equal(check(await request('/d/' + data.id)).body.length, 2048);
}, { upstreamTimeoutMs: 100, uploadIdleTimeoutMs: 5000 });

httpTest('a storage service that never answers still times out with 502', async ({ post, mock, app }) => {
    mock.respond = () => {};
    check(await post(form(filePart(largeFile))), 502);
    assert.equal(app.limiter.stats().uploads, 0);
}, { upstreamTimeoutMs: 150 });

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

httpTest('slug check, preview and HEAD download share one per-IP limit', async ({ upload, request, app }) => {
    const id = await upload();
    const from = ip => ({ headers: { 'X-Real-IP': ip } });
    const a = from('203.0.113.1');
    check(await request('/api/slug/' + id, a));
    check(await request('/f/' + id, a));
    check(await request('/d/' + id, { ...a, method: 'HEAD' }));

    const slug = await request('/api/slug/' + id, a);
    assert.equal(json(slug, 429).status, 'error');
    const preview = check(await request('/f/' + id, a), 429);
    assert.match(preview.headers['content-type'], /^text\/html/);
    assert.doesNotMatch(preview.body.toString(), new RegExp(filename));
    const head = check(await request('/d/' + id, { ...a, method: 'HEAD' }), 429);
    const alias = check(await request('/api/download/' + id, { ...a, method: 'HEAD' }), 429);
    for (const blocked of [slug, preview, head, alias]) {
        const wait = Number(blocked.headers['retry-after']);
        assert.ok(wait >= 1 && wait <= 60, `Retry-After: ${wait}`);
    }

    // Real downloads have their own budget; other visitors are unaffected.
    assert.deepEqual(check(await request('/d/' + id, a)).body, largeFile);
    check(await request('/f/' + id, from('203.0.113.2')));
    assert.equal(app.lookupRateLimiter.size, 2);
}, { lookupRateLimitMax: 3, trustProxy: true });

httpTest('"busy" answers do not use up the upload rate limit', async ({ pendingUpload, post, mock }) => {
    const body = form(filePart(Buffer.of(42)));
    const pending = pendingUpload();
    await mock.started;
    for (let i = 0; i < 5; i++) check(await post(body), 503);
    check(await pending.finish());
    check(await post(body));
    check(await post(body), 429);
}, { maxConcurrentUploads: 1, uploadRateLimitMax: 2 });

httpTest('a client that sends its whole body before reading still receives 429 and Retry-After', async ({ post, port }) => {
    check(await post(form(filePart(Buffer.of(42)))));
    const body = form(filePart(Buffer.alloc(16 * 1024 * 1024)));
    const socket = net.connect(port, host);
    socket.pause();
    // Rejects (EPIPE / ECONNRESET) if the server slams the connection shut.
    await new Promise((resolve, reject) => {
        socket.on('error', reject);
        socket.write(`POST /api/upload HTTP/1.1\r\nHost: x\r\nContent-Type: ${formHeaders['Content-Type']}\r\n` +
            `Content-Length: ${body.length}\r\n\r\n`);
        socket.write(body, resolve);
    });
    let text = '';
    for await (const chunk of socket) text += chunk;
    assert.match(text, /^HTTP\/1\.1 429 /);
    assert.match(text, /\r\nRetry-After: \d+\r\n/);
}, { uploadRateLimitMax: 1 });

// ---------------------------------------------------------------------------
// Health and self-hosted assets
// ---------------------------------------------------------------------------

httpTest('healthz reports 503 while the data directory is not writable', async ({ request, dataDir, app }) => {
    assert.deepEqual(json(await request('/healthz')), { status: 'ok', checks: { data: 'ok' } });
    assert.deepEqual(await fs.readdir(dataDir), []); // the probe cleans up
    await fs.rm(dataDir, { recursive: true });
    const broken = await request('/healthz');
    assert.deepEqual(json(broken, 503), { status: 'error', checks: { data: 'not_writable' } });
    assert.equal(broken.body.includes(dataDir), false);
    check(await request('/healthz', { method: 'HEAD' }), 503);
    await fs.mkdir(dataDir);
    json(await request('/healthz'));
    assert.equal(app.limiter.stats().total, 0);
});

httpTest('healthz probes the disk at most once per cache period', async ({ request, dataDir }) => {
    json(await request('/healthz'));
    await fs.rm(dataDir, { recursive: true });
    json(await request('/healthz')); // cached
}, { healthCacheMs: 60000 });

httpTest('pages load nothing from third parties and use no inline script or style', async ({ request, upload }) => {
    const id = await upload();
    for (const [url, status] of [['/', 200], ['/f/' + id, 200], ['/f/missing', 404]]) {
        const page = check(await request(url), status);
        const csp = page.headers['content-security-policy'];
        assert.doesNotMatch(csp, /https?:|unsafe-|\*/);
        const html = page.body.toString();
        assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=/i);
        const assets = [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/g)].map(m => m[1]);
        assert.ok(assets.length >= 4);
        for (const asset of assets) {
            assert.doesNotMatch(asset, /^(?:https?:)?\/\//);
            check(await request(new URL(asset, 'http://localhost/').pathname));
        }
    }
    const css = check(await request('/vendor/fonts/fonts.css'));
    assert.match(css.headers['cache-control'], /max-age=3600/);
    const fonts = [...css.body.toString().matchAll(/url\("([^"]+)"\)/g)].map(m => m[1]);
    assert.equal(fonts.length, 4);
    for (const font of fonts) {
        const result = check(await request('/vendor/fonts/' + font));
        assert.equal(result.headers['content-type'], 'font/woff2');
        assert.match(result.headers['cache-control'], /immutable/);
        assert.equal(result.body.toString('latin1', 0, 4), 'wOF2');
    }
});

// Same SHA-384 digests as the SRI attributes used when these came from a CDN.
for (const [file, sha384] of [
    ['lucide-1.21.0.min.js', 'xphWpUp6pRlNpM8BxCtyoW96oteA0kPxUX0VP6V32gICuE4ViDFBfaoyj5BS7M4w'],
    ['qrious-4.0.2.min.js', 'Dr98ddmUw2QkdCarNQ+OL7xLty7cSxgR0T7v1tq4UErS/qLV0132sBYTolRAFuOV']
]) {
    httpTest(`vendored ${file} is the unmodified upstream release`, async ({ request }) => {
        const { body, headers } = check(await request('/vendor/' + file));
        assert.equal(crypto.createHash('sha384').update(body).digest('base64'), sha384);
        assert.match(headers['cache-control'], /immutable/);
    });
}

httpTest('pages promise key deletion, not deletion of the stored copy', async ({ upload, request, dataDir }) => {
    const id = await upload(Buffer.from('payload'));
    const expiredId = await upload(Buffer.from('payload'));
    const file = path.join(dataDir, `${expiredId}.json`);
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file)), expiresAt: Date.now() - 1000 }));
    for (const [url, status] of [['/', 200], ['/f/' + id, 200], ['/f/' + expiredId, 404], ['/f/missing', 404]]) {
        const html = check(await request(url), status).body.toString();
        assert.match(html, /şifre çözme anahtarı silinir/, url);
        assert.doesNotMatch(html, /sistemden kalıcı|yakında kalıcı|otomatik olarak silinir|içinde silinecek/, url);
    }
});
