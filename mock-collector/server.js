// Mock PostHog ingest + sourcemap-upload endpoint.
// Logs every incoming request (method, path, query, headers, body) to ../captured/
// as a sequentially-numbered .json file, and returns a permissive 200 response
// shaped enough to keep posthog-js / posthog-cli happy.
//
// Usage:  node server.js [--port=PORT]
// Default port: 8000

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const argPort = process.argv.find((a) => a.startsWith('--port='));
const PORT = argPort ? Number(argPort.split('=')[1]) : 8000;
const CAPTURE_DIR = path.resolve(__dirname, '..', 'captured', 'raw');

fs.mkdirSync(CAPTURE_DIR, { recursive: true });

let seq = 0;
function nextSeq() {
    seq += 1;
    return String(seq).padStart(4, '0');
}

function tryParseJson(buf) {
    try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

function tryParseForm(buf) {
    try {
        const s = buf.toString('utf8');
        if (!s.includes('=')) return null;
        const params = new URLSearchParams(s);
        const out = {};
        for (const [k, v] of params) out[k] = v;
        return out;
    } catch { return null; }
}

function maybeDecompress(buf, encoding) {
    if (!encoding) return buf;
    try {
        if (encoding === 'gzip') return zlib.gunzipSync(buf);
        if (encoding === 'deflate') return zlib.inflateSync(buf);
        if (encoding === 'br') return zlib.brotliDecompressSync(buf);
    } catch (e) {
        return buf;
    }
    return buf;
}

const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const decoded = maybeDecompress(raw, req.headers['content-encoding']);

        const ct = (req.headers['content-type'] || '').toLowerCase();
        let parsed = null;
        let parseKind = 'binary';
        if (ct.includes('application/json')) {
            parsed = tryParseJson(decoded);
            parseKind = parsed === null ? 'json-parse-failed' : 'json';
        } else if (ct.includes('application/x-www-form-urlencoded')) {
            parsed = tryParseForm(decoded);
            parseKind = parsed === null ? 'form-parse-failed' : 'form';
            // posthog-js sometimes posts JSON inside a form `data` field, optionally base64
            if (parsed && typeof parsed.data === 'string') {
                let candidate = parsed.data;
                // posthog-js can base64-encode `data` when compression=base64
                try {
                    const maybeB64 = Buffer.from(candidate, 'base64').toString('utf8');
                    if (maybeB64.trim().startsWith('{') || maybeB64.trim().startsWith('[')) candidate = maybeB64;
                } catch { /* ignore */ }
                const inner = tryParseJson(candidate);
                if (inner) parsed.data = inner;
            }
        } else if (ct.includes('text/')) {
            parsed = decoded.toString('utf8');
            parseKind = 'text';
        } else if (decoded.length > 0 && (decoded[0] === 0x7b || decoded[0] === 0x5b)) {
            // looks like JSON
            parsed = tryParseJson(decoded);
            parseKind = parsed === null ? 'json-parse-failed' : 'json-sniffed';
        }

        const url = new URL(req.url, `http://localhost:${PORT}`);
        const record = {
            seq: nextSeq(),
            ts: new Date().toISOString(),
            method: req.method,
            path: url.pathname,
            query: Object.fromEntries(url.searchParams),
            headers: req.headers,
            content_length: raw.length,
            content_length_decoded: decoded.length,
            parse: parseKind,
            body: parsed !== null ? parsed : decoded.toString('base64'),
            body_encoded: parsed === null,
        };

        const safePath = url.pathname.replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '') || 'root';
        const filename = `${record.seq}_${req.method}_${safePath}.json`;
        fs.writeFileSync(path.join(CAPTURE_DIR, filename), JSON.stringify(record, null, 2));

        // Compact one-line console log
        const bodyPreview = typeof parsed === 'object' && parsed !== null
            ? Object.keys(parsed).slice(0, 5).join(',')
            : '';
        console.log(`[${record.seq}] ${req.method} ${url.pathname} (${raw.length}B → ${decoded.length}B, ${parseKind}) ${bodyPreview ? '{' + bodyPreview + '}' : ''}`);

        // Respond with a permissive shape that won't break clients
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', '*');
        res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');

        // Serve the real posthog-js lazy-loaded modules out of node_modules so the SDK
        // gets a working `captureException` / `autocapture` extension. Without this the
        // SDK silently no-ops captureException, and we never see the frames.
        if (req.method === 'GET' && url.pathname.startsWith('/static/')) {
            const moduleName = url.pathname.replace(/^\/static\//, '').split('?')[0];
            const distPath = path.resolve(
                __dirname,
                '..',
                'nextjs-app',
                'node_modules',
                'posthog-js',
                'dist',
                moduleName,
            );
            res.setHeader('Content-Type', 'application/javascript');
            if (fs.existsSync(distPath)) return res.end(fs.readFileSync(distPath));
            return res.end('');
        }
        // /array/<key>/config.js is the SDK's remote-config bootstrap. Empty JS is fine —
        // the SDK falls back to defaults when nothing meaningful is returned.
        if (req.method === 'GET' && url.pathname.startsWith('/array/')) {
            res.setHeader('Content-Type', 'application/javascript');
            return res.end('');
        }
        // Endpoint-specific shapes posthog-js / posthog-cli expect:
        if (url.pathname.startsWith('/decide') || url.pathname.startsWith('/flags')) {
            return res.end(JSON.stringify({
                config: { enable_collect_everything: true },
                featureFlags: {},
                featureFlagPayloads: {},
                sessionRecording: false,
                supportedCompression: ['gzip-js'],
                editorParams: {},
                surveys: false,
                toolbarParams: {},
                isAuthenticated: false,
                siteApps: [],
                quotaLimited: [],
                analytics: { endpoint: '/i/v0/e/' },
            }));
        }
        // GET /api/projects/:id/error_tracking/releases/hash/:hash → 404 if not seen,
        // so the CLI creates a release. We remember the hash → release id mapping.
        if (req.method === 'GET' && /\/error_tracking\/releases\/hash\//.test(url.pathname)) {
            const hash = url.pathname.split('/error_tracking/releases/hash/')[1];
            const existing = globalThis.__releasesByHash?.[hash];
            if (existing) {
                res.statusCode = 200;
                return res.end(JSON.stringify(existing));
            }
            res.statusCode = 404;
            return res.end(JSON.stringify({ detail: 'Not found.' }));
        }
        // POST /api/projects/:id/error_tracking/releases/ → create. Echo back a shape that
        // matches ErrorTrackingReleaseSerializer fields (id, hash_id, team_id, created_at, metadata, version, project).
        if (req.method === 'POST' && /\/error_tracking\/releases\/?$/.test(url.pathname)) {
            const body = (typeof parsed === 'object' && parsed) || {};
            const release = {
                id: crypto.randomUUID(),
                hash_id: body.hash_id || ('mock-hash-' + record.seq),
                team_id: 1,
                created_at: new Date().toISOString(),
                metadata: body.metadata || null,
                version: body.version || '0.0.0',
                project: body.project || 'mock-project',
            };
            globalThis.__releasesByHash ||= {};
            globalThis.__releasesByHash[release.hash_id] = release;
            res.statusCode = 201;
            return res.end(JSON.stringify(release));
        }
        // Bulk start upload: POST /api/projects/:id/error_tracking/symbol_sets/bulk_start_upload
        // CLI sends { symbol_sets: [{chunk_id, release_id, content_hash}, ...], force }
        // It expects back symbol_set ids + presigned URLs per chunk_id.
        if (req.method === 'POST' && /\/error_tracking\/symbol_sets\/bulk_start_upload/.test(url.pathname)) {
            const body = (typeof parsed === 'object' && parsed) || {};
            const symbolSets = body.symbol_sets || (body.chunk_ids || []).map((cid) => ({ chunk_id: cid }));
            const id_map = {};
            for (const s of symbolSets) {
                id_map[s.chunk_id] = {
                    symbol_set_id: crypto.randomUUID(),
                    presigned_url: {
                        url: `http://127.0.0.1:${PORT}/_mock_s3_upload/${encodeURIComponent(s.chunk_id)}`,
                        fields: {},
                    },
                };
            }
            return res.end(JSON.stringify({ id_map }));
        }
        // Bulk finish upload: PUT /api/projects/:id/error_tracking/symbol_sets/bulk_finish_upload
        // Body: { content_hashes: { <symbol_set_id>: <content_hash> } } → 200 ok
        if (/\/error_tracking\/symbol_sets\/bulk_finish_upload/.test(url.pathname)) {
            return res.end(JSON.stringify({ ok: true }));
        }
        // Legacy per-chunk start_upload: POST /api/projects/:id/error_tracking/symbol_sets/start_upload?chunk_id=X
        if (req.method === 'POST' && /\/error_tracking\/symbol_sets\/start_upload/.test(url.pathname)) {
            const chunk_id = url.searchParams.get('chunk_id');
            return res.end(JSON.stringify({
                presigned_url: {
                    url: `http://127.0.0.1:${PORT}/_mock_s3_upload/${encodeURIComponent(chunk_id || 'unknown')}`,
                    fields: {},
                },
                symbol_set_id: crypto.randomUUID(),
            }));
        }
        // Legacy create: POST /api/projects/:id/error_tracking/symbol_sets/?chunk_id=X
        if (req.method === 'POST' && /\/error_tracking\/symbol_sets\/?$/.test(url.pathname)) {
            return res.end(JSON.stringify({ ok: true }));
        }
        // Per-symbol finish_upload PUT
        if (/\/error_tracking\/symbol_sets\/[^/]+\/finish_upload/.test(url.pathname)) {
            return res.end(JSON.stringify({ ok: true }));
        }
        // The CLI POSTs the actual sourcemap bytes to the presigned URL we returned. Accept anything.
        if (url.pathname.startsWith('/_mock_s3_upload/')) {
            return res.end(JSON.stringify({ ok: true }));
        }
        return res.end(JSON.stringify({ status: 'ok', seq: record.seq }));
    });
    req.on('error', (err) => {
        console.error('request error:', err.message);
        try { res.statusCode = 500; res.end(); } catch { /* */ }
    });
});

server.listen(PORT, () => {
    console.log(`mock-collector listening on http://127.0.0.1:${PORT}`);
    console.log(`writing captures to ${CAPTURE_DIR}`);
});
