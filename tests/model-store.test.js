// First-run model download / import against a local HTTP server (no internet needed).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { MODEL, findModel, downloadModel, importModel, friendlyModelError } = require('../core/model-store');

const bytes = crypto.randomBytes(300 * 1024);
const gz = zlib.gzipSync(bytes);
const fakeModel = {
    fileName: 'model.onnx',
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    downloadSize: gz.length,
    urls: [],
};

function startServer() {
    const server = http.createServer((req, res) => {
        if (req.url === '/redirect.gz') { res.writeHead(302, { Location: '/m.onnx.gz' }); res.end(); return; }
        if (req.url === '/m.onnx.gz') { res.writeHead(200, { 'Content-Length': gz.length }); res.end(gz); return; }
        if (req.url === '/m.onnx') { res.writeHead(200); res.end(bytes); return; } // no Content-Length
        if (req.url === '/wrong.gz') { const w = zlib.gzipSync(crypto.randomBytes(bytes.length)); res.writeHead(200, { 'Content-Length': w.length }); res.end(w); return; }
        if (req.url === '/slow.gz') {
            res.writeHead(200, { 'Content-Length': gz.length });
            let i = 0;
            const timer = setInterval(() => {
                if (i >= gz.length || res.destroyed) { clearInterval(timer); res.end(); return; }
                res.write(gz.subarray(i, i + 4096));
                i += 4096;
            }, 20);
            req.on('close', () => clearInterval(timer));
            return;
        }
        res.writeHead(404); res.end();
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-model-'));
const leftovers = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.part')) : []);

test('model descriptor: Demucs DnR, checked by size and SHA-256, downloaded from the GitHub Release', () => {
    assert.equal(MODEL.fileName, 'demucs-dnr-v1.onnx');
    assert.match(MODEL.sha256, /^[0-9a-f]{64}$/);
    assert.match(MODEL.urls[0], /^https:\/\/github\.com\/[^/]+\/TachAm\/releases\/download\/model-v1\/demucs-dnr-v1\.onnx\.gz$/);
    const real = path.join(__dirname, '..', 'models', MODEL.fileName);
    if (fs.existsSync(real)) {
        assert.equal(fs.statSync(real).size, MODEL.size, 'descriptor matches models/ (run npm run release:model after changing the model)');
        assert.equal(crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex'), MODEL.sha256);
    }
});

test('download: gzip through a redirect, progress, verified, no .part left; 404 falls through to the next link', async () => {
    const { server, base } = await startServer();
    const dir = tmp();
    try {
        const progress = [];
        const logs = [];
        const file = await downloadModel({ destDir: dir, model: fakeModel, urls: [`${base}/missing.gz`, `${base}/redirect.gz`], onProgress: (r, t) => progress.push([r, t]), log: (m) => logs.push(m) });
        assert.equal(file, path.join(dir, 'model.onnx'));
        assert.ok(fs.readFileSync(file).equals(bytes));
        assert.deepEqual(progress[progress.length - 1], [gz.length, gz.length]);
        assert.match(logs[0], /HTTP 404/);
        assert.deepEqual(leftovers(dir), []);
        assert.equal(findModel([path.join(dir, 'nope'), dir], fakeModel), file);

        fs.rmSync(file);
        await downloadModel({ destDir: dir, model: fakeModel, urls: [`${base}/m.onnx`] }); // plain, no Content-Length
        assert.ok(fs.readFileSync(file).equals(bytes));
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('download: wrong content is rejected, cancel stops it, nothing half-written stays', async () => {
    const { server, base } = await startServer();
    const dir = tmp();
    try {
        await assert.rejects(downloadModel({ destDir: dir, model: fakeModel, urls: [`${base}/wrong.gz`] }), /không đúng/);
        assert.equal(findModel([dir], fakeModel), null);

        const controller = new AbortController();
        const pending = downloadModel({ destDir: dir, model: fakeModel, urls: [`${base}/slow.gz`], signal: controller.signal, onProgress: (r) => { if (r > 20000) controller.abort(); } });
        await assert.rejects(pending, (e) => friendlyModelError(e) === 'Đã huỷ tải model.');
        assert.equal(findModel([dir], fakeModel), null);
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(leftovers(dir), []);

        await assert.rejects(downloadModel({ destDir: dir, model: fakeModel, urls: ['http://127.0.0.1:1/m.onnx.gz'] }),
            (e) => /Không kết nối được/.test(friendlyModelError(e)));
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('import: .onnx or .onnx.gz from disk, wrong files refused; size-only check finds it on next start', async () => {
    const src = tmp();
    const dir = tmp();
    try {
        fs.writeFileSync(path.join(src, 'a.onnx'), bytes);
        fs.writeFileSync(path.join(src, 'a.onnx.gz'), gz);
        fs.writeFileSync(path.join(src, 'bad.onnx'), crypto.randomBytes(1000));
        await assert.rejects(importModel({ sourcePath: path.join(src, 'bad.onnx'), destDir: dir, model: fakeModel }), /không đúng/);
        assert.equal(findModel([dir], fakeModel), null);
        await importModel({ sourcePath: path.join(src, 'a.onnx.gz'), destDir: dir, model: fakeModel });
        assert.ok(fs.readFileSync(path.join(dir, 'model.onnx')).equals(bytes));
        fs.rmSync(path.join(dir, 'model.onnx'));
        await importModel({ sourcePath: path.join(src, 'a.onnx'), destDir: dir, model: fakeModel });
        assert.ok(findModel([dir], fakeModel));
        assert.deepEqual(leftovers(dir), []);
    } finally {
        fs.rmSync(src, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
