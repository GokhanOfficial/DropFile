'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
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
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'success', data: { url: mock.url + '/stored' } }));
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
    return { request, post, upload, pendingUpload, mock, dataDir, app: server.app };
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
