// Real models through the app's job worker (worker_threads), CPU only. Skipped when the
// models or ffmpeg are not in place, or with TACHAM_SKIP_MODEL=1.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { probeMedia } = require('../core/probe');

const ROOT = path.join(__dirname, '..');
const FFMPEG = process.env.TACHAM_FFMPEG || path.join(ROOT, 'resources', 'ffmpeg', 'ffmpeg.exe');
const MODELS = path.join(ROOT, 'models');
const missing = !fs.existsSync(FFMPEG) ? 'no ffmpeg'
    : !fs.existsSync(path.join(MODELS, 'demucs-dnr-v1.onnx')) ? 'no Demucs model'
        : process.env.TACHAM_SKIP_MODEL ? 'TACHAM_SKIP_MODEL' : false;

function runWorker(workerData, { cancelAfterProgress = false } = {}) {
    return new Promise((resolve) => {
        const events = [];
        const worker = new Worker(path.join(ROOT, 'core', 'job-worker.js'), { workerData });
        worker.on('message', (m) => {
            events.push(m);
            if (cancelAfterProgress && m.type === 'progress') worker.postMessage('cancel');
            if (m.type === 'done' || m.type === 'error') worker.terminate().then(() => resolve({ last: m, events }));
        });
    });
}

test('real Demucs (Chuẩn + Nhanh) in the job worker: outputs, phases, progress, cancel', { skip: missing, timeout: 10 * 60 * 1000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-int-'));
    try {
        // 20 s video: a tone with some noise, under a non-ASCII name.
        const input = path.join(dir, 'thử nghiệm.mp4');
        execFileSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:d=20', '-f', 'lavfi', '-i', 'sine=f=440:d=20',
            '-f', 'lavfi', '-i', 'anoisesrc=d=20:a=0.05', '-filter_complex', '[1][2]amix=2[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', input]);
        const base = { inputPath: input, ffmpegPath: FFMPEG, modelsDir: MODELS, cacheDir: path.join(dir, 'cache'), useGpu: false };

        const started = Date.now();
        const { last, events } = await runWorker({ ...base, component: 'sfx', mode: 'standard', format: 'm4a' });
        assert.equal(last.type, 'done', JSON.stringify(last));
        const phases = events.filter((e) => e.type === 'phase').map((e) => e.phase);
        assert.deepEqual(phases, ['prepare', 'separate', 'export']);
        const progress = events.filter((e) => e.type === 'progress');
        assert.equal(progress[progress.length - 1].done, progress[progress.length - 1].total);
        assert.equal(last.result.provider, 'cpu');
        assert.match(path.basename(last.result.outputPath), /^thử nghiệm - ASMR - SFX\.m4a$/);
        const info = await probeMedia(FFMPEG, last.result.outputPath);
        assert.ok(Math.abs(info.durationSec - 20) < 0.2, `duration ${info.durationSec}`);
        console.log(`Demucs CPU, 20 s audio: ${((Date.now() - started) / 1000).toFixed(1)} s`);

        const speech = await runWorker({ ...base, component: 'speech', format: 'wav' });
        assert.equal(speech.last.type, 'done');
        assert.equal(speech.last.result.cacheHit, true);

        const fast = await runWorker({ ...base, component: 'music', mode: 'fast', format: 'flac' });
        assert.equal(fast.last.type, 'done', JSON.stringify(fast.last));
        assert.equal(fast.last.result.plan.overlap, 0.02);
        assert.equal(fast.last.result.cacheHit, false, 'Nhanh has its own stems');
        const fastInfo = await probeMedia(FFMPEG, fast.last.result.outputPath);
        assert.ok(Math.abs(fastInfo.durationSec - 20) < 0.2, `fast duration ${fastInfo.durationSec}`);

        const cancelDir = path.join(dir, 'cancelled');
        const cancelled = await runWorker({ ...base, inputPath: input, cacheDir: path.join(dir, 'cache2'), outputDir: cancelDir, component: 'music' }, { cancelAfterProgress: true });
        assert.equal(cancelled.last.type, 'error');
        assert.equal(cancelled.last.cancelled, true);
        assert.equal(cancelled.last.error, 'Đã huỷ.');
        assert.ok(!fs.existsSync(cancelDir) || fs.readdirSync(cancelDir).length === 0, 'no output after cancel');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
