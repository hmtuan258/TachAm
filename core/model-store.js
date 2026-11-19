// The Demucs model is not in the installer: on first run the app downloads it (gzip, from the
// GitHub Release) or imports a copy from disk, checks its SHA-256 and keeps it in userData/models.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

// Publish with: npm run release:model (writes dist/release/demucs-dnr-v1.onnx.gz and prints these).
const GITHUB_OWNER = 'hmtuan258';
const MODEL = Object.freeze({
    fileName: 'demucs-dnr-v1.onnx',
    size: 113063586,
    sha256: '5b9c176ca9b041df0a42aa84dfed9fc0017d7c2364a3c7a68ce08f069a39f3f2',
    downloadSize: 62783402, // approximate .gz size, for the progress bar when no Content-Length
    urls: Object.freeze([
        `https://github.com/${GITHUB_OWNER}/TachAm/releases/download/model-v1/demucs-dnr-v1.onnx.gz`,
    ]),
});

const CANCELLED = 'Model download cancelled.';

/** First directory holding the model with the expected size, or null. */
function findModel(dirs, model = MODEL) {
    for (const dir of dirs.filter(Boolean)) {
        const file = path.join(dir, model.fileName);
        try {
            if (fs.statSync(file).size === model.size) return file;
        } catch (_) { }
    }
    return null;
}

/** Hashes as it passes data through, counting bytes. */
function hashingStream() {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const stream = new Transform({
        transform(chunk, _enc, done) {
            hash.update(chunk);
            bytes += chunk.length;
            done(null, chunk);
        },
    });
    return { stream, result: () => ({ sha256: hash.digest('hex'), bytes }) };
}

function verify({ sha256, bytes }, model) {
    if (bytes !== model.size || sha256 !== model.sha256) {
        throw new Error(`File model không đúng (kích thước ${bytes} byte, SHA-256 ${sha256.slice(0, 12)}…). Có thể file bị hỏng hoặc không phải model của Tách Âm.`);
    }
}

/**
 * Writes `source` (a readable of the model, gzip or not) to destDir/model.fileName through a
 * .part file; the final file only appears once size and SHA-256 match.
 */
async function writeVerified(source, { destDir, gzip, model, signal }) {
    fs.mkdirSync(destDir, { recursive: true });
    const finalPath = path.join(destDir, model.fileName);
    const partPath = `${finalPath}.part`;
    const check = hashingStream();
    try {
        const stages = [source];
        if (gzip) stages.push(zlib.createGunzip());
        stages.push(check.stream, fs.createWriteStream(partPath));
        await (signal ? pipeline(...stages, { signal }) : pipeline(...stages));
        verify(check.result(), model);
        fs.renameSync(partPath, finalPath);
        return finalPath;
    } catch (error) {
        if (signal && signal.aborted) throw new Error(CANCELLED);
        throw error;
    } finally {
        try { fs.rmSync(partPath, { force: true }); } catch (_) { }
    }
}

/**
 * Downloads the model, trying each URL in turn.
 * @param {{ destDir: string, model?: typeof MODEL, urls?: string[], fetchImpl?: typeof fetch,
 *   signal?: AbortSignal, onProgress?: (received: number, total: number) => void, log?: (m: string) => void }} p
 * @returns {Promise<string>} model path
 */
async function downloadModel({ destDir, model = MODEL, urls = model.urls, fetchImpl = fetch, signal, onProgress, log = () => {} }) {
    let lastError = null;
    for (const url of urls) {
        if (signal && signal.aborted) throw new Error(CANCELLED);
        try {
            const response = await fetchImpl(url, { signal, redirect: 'follow' });
            if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
            const total = Number(response.headers.get('content-length')) || model.downloadSize;
            let received = 0;
            let lastReport = 0;
            const counter = new Transform({
                transform(chunk, _enc, done) {
                    received += chunk.length;
                    const now = Date.now();
                    if (onProgress && (now - lastReport > 150 || received >= total)) {
                        lastReport = now;
                        onProgress(received, total);
                    }
                    done(null, chunk);
                },
            });
            const body = Readable.fromWeb(response.body);
            const source = body.pipe(counter);
            body.on('error', (e) => counter.destroy(e));
            const result = await writeVerified(source, { destDir, gzip: /\.gz(\?|$)/.test(url), model, signal });
            if (onProgress) onProgress(total, total);
            return result;
        } catch (error) {
            if ((signal && signal.aborted) || String(error.message).includes(CANCELLED)) throw new Error(CANCELLED);
            lastError = error;
            log(`Tải model từ ${url} lỗi: ${error.message}`);
        }
    }
    throw lastError || new Error('Không có link tải model.');
}

/** Copies a model file chosen by the user (.onnx or .onnx.gz) after checking it. */
async function importModel({ sourcePath, destDir, model = MODEL }) {
    const gzip = /\.gz$/i.test(sourcePath);
    return writeVerified(fs.createReadStream(sourcePath), { destDir, gzip, model });
}

/** Vietnamese message for the first-run screen. */
function friendlyModelError(error) {
    const message = String((error && error.message) || error || '');
    if (message.includes(CANCELLED)) return 'Đã huỷ tải model.';
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(message)) return 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại, hoặc chọn file model có sẵn.';
    if (/HTTP 404/.test(message)) return 'Không tìm thấy file model trên máy chủ (HTTP 404).';
    if (/HTTP \d+/.test(message)) return `Máy chủ trả lỗi (${message.match(/HTTP \d+/)[0]}). Thử lại sau.`;
    if (/ENOSPC/.test(message)) return 'Ổ đĩa không đủ chỗ cho model (cần khoảng 120 MB).';
    if (/incorrect header check|unexpected end of file|Z_/i.test(message)) return 'File tải về bị hỏng. Thử lại.';
    return message;
}

module.exports = { MODEL, CANCELLED, findModel, downloadModel, importModel, friendlyModelError };
