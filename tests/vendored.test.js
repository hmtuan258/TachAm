// Tests for the stem-separation core copied from ClipForge (tests/stem-separation.test.js),
// keeping only the parts that apply to TachAm (no Studio render / packaging checks).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { makeFft } = require('../core/stem-separation/fft');
const dnr = require('../core/stem-separation/demucs-dnr');
const stem = require('../core/stem-separation');

const SEG = dnr.DNR_SEGMENT_SAMPLES;
const PLANE = 4 * 2048 * 374;

// The STFT frames at the very ends of a segment are only partly covered (the model's time
// branch fills that in), so identity checks skip EDGE samples at each end of the signal.
const EDGE = 8192;
function snrDb(ref, out, from = EDGE, to = ref.length - EDGE) {
    let p = 0, e = 0;
    for (let i = from; i < to; i++) { p += ref[i] * ref[i]; e += (ref[i] - out[i]) ** 2; }
    return 10 * Math.log10(p / e);
}
function tone(n, seed) {
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = 0.3 * Math.sin(2 * Math.PI * (220 + seed * 37) * i / 44100) + 0.2 * Math.sin(2 * Math.PI * (1375 + seed) * i / 44100);
    return x;
}
// Fake network: source 0 (music) = the mix spectrogram, others silent, no time branch.
const identityCore = async (mix, mag) => {
    const spec = new Float32Array(3 * PLANE);
    spec.set(mag, 0);
    return { spec, time: new Float32Array(3 * 2 * SEG) };
};

test('mixed-radix FFT matches a direct DFT', () => {
    for (const n of [60, 4096 / 64]) {
        const fft = makeFft(n);
        const re = Float64Array.from({ length: n }, (_, i) => Math.sin(i * 0.7) + 0.3 * Math.cos(i * 2.1));
        const im = Float64Array.from({ length: n }, (_, i) => 0.5 * Math.sin(i * 1.3));
        const oRe = new Float64Array(n), oIm = new Float64Array(n);
        fft(re, im, oRe, oIm);
        for (let k = 0; k < n; k++) {
            let sr = 0, si = 0;
            for (let t = 0; t < n; t++) {
                const a = -2 * Math.PI * k * t / n;
                sr += re[t] * Math.cos(a) - im[t] * Math.sin(a);
                si += re[t] * Math.sin(a) + im[t] * Math.cos(a);
            }
            assert.ok(Math.abs(sr - oRe[k]) < 1e-8 && Math.abs(si - oIm[k]) < 1e-8, `n=${n} k=${k}`);
        }
    }
    assert.throws(() => makeFft(7 * 64), /Unsupported FFT size/);
});

test('segment STFT -> iSTFT reproduces the input (identity network)', async () => {
    const left = tone(SEG, 1), right = tone(SEG, 2);
    const [music, sfx] = await dnr.separateSegment(identityCore, left, right);
    assert.ok(snrDb(left, music[0]) > 100, `left ${snrDb(left, music[0])}`);
    assert.ok(snrDb(right, music[1]) > 100, `right ${snrDb(right, music[1])}`);
    assert.equal(Math.max(...sfx[0].slice(0, 1000).map(Math.abs)), 0);
});

test('file separation streams overlapping segments back to the full signal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stem-test-'));
    try {
        const n = Math.round(SEG * 1.6); // 3 overlapping segments, the last one padded
        const L = tone(n, 3), R = tone(n, 4);
        const buf = Buffer.alloc(n * 8);
        for (let i = 0; i < n; i++) { buf.writeFloatLE(L[i], i * 8); buf.writeFloatLE(R[i], i * 8 + 4); }
        const inputRawPath = path.join(dir, 'mix.f32');
        fs.writeFileSync(inputRawPath, buf);
        const outputRawPaths = { music: path.join(dir, 'm.f32'), sfx: path.join(dir, 's.f32'), speech: path.join(dir, 'v.f32') };
        const progress = [];
        const res = await dnr.separateRawStereoFile({ inputRawPath, outputRawPaths, runCore: identityCore, overlap: 0.25, onProgress: (d, t) => progress.push(`${d}/${t}`) });
        assert.equal(res.numSamples, n);
        assert.deepEqual(progress, ['0/3', '1/3', '2/3', '3/3']); // 0/N once the model is loaded
        const out = fs.readFileSync(outputRawPaths.music);
        assert.equal(out.length, n * 8);
        const oL = new Float32Array(n);
        for (let i = 0; i < n; i++) oL[i] = out.readFloatLE(i * 8);
        assert.ok(snrDb(L, oL) > 90, `snr ${snrDb(L, oL)}`);
        assert.equal(fs.statSync(outputRawPaths.speech).size, n * 8);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});


test('model lookup order and cache key', () => {
    const present = new Set([path.join('U', 'models', stem.STEM_MODEL_FILENAME), path.join('A', 'models', stem.STEM_MODEL_FILENAME)]);
    const exists = (p) => present.has(p);
    assert.equal(stem.resolveStemModelPath({ userDataPath: 'U', appRoot: 'A', env: {}, exists }), path.join('U', 'models', stem.STEM_MODEL_FILENAME));
    assert.equal(stem.resolveStemModelPath({ appRoot: 'A', env: {}, exists }), path.join('A', 'models', stem.STEM_MODEL_FILENAME));
    assert.equal(stem.resolveStemModelPath({ explicitPath: 'X.onnx', env: {}, exists: (p) => p === 'X.onnx' }), 'X.onnx');
    assert.equal(stem.resolveStemModelPath({ env: {}, exists }), null);

    const statFn = (p) => ({ size: p.endsWith('.onnx') ? 113 : 50 * 1024 * 1024, mtimeMs: Date.now() });
    const content = (fill) => (offset, length) => Buffer.alloc(length, fill);
    const k1 = stem.buildStemCacheKey('a/in.mp4', 'm.onnx', { statFn, readSample: content(1) });
    assert.equal(k1, stem.buildStemCacheKey('b/re-downloaded.mp4', 'm.onnx', { statFn, readSample: content(1) }), 'same content, other path / newer mtime: same stems');
    assert.notEqual(k1, stem.buildStemCacheKey('a/in.mp4', 'm.onnx', { statFn, readSample: content(2) }), 'different content: new stems');
    assert.deepEqual(Object.keys(stem.getStemCachePaths('c', k1)), ['music', 'sfx', 'speech']);
});

test('one separation per video: a second job waits for the first and reuses its stems', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stem-lock-'));
    try {
        const key = 'abc';
        let cached = false;
        const first = await stem.acquireStemLock({ cacheDir: dir, key, isCached: () => cached, pollMs: 10 });
        assert.ok(first, 'first job gets the lock');
        first.update(3, 10);
        const seen = [];
        const waiting = stem.acquireStemLock({ cacheDir: dir, key, isCached: () => cached, onProgress: (d, t) => seen.push(`${d}/${t}`), pollMs: 10 });
        await new Promise((r) => setTimeout(r, 40));
        cached = true; // first job finished its stems
        first.release();
        assert.equal(await waiting, null, 'second job returns without separating');
        assert.ok(seen.includes('3/10'), 'the waiter reports the running job progress');

        // A holder that stopped updating is taken over.
        const stale = await stem.acquireStemLock({ cacheDir: dir, key: 'k2', isCached: () => false });
        const lockFile = path.join(dir, 'k2.tmp-lock');
        const old = new Date(Date.now() - 10 * 60 * 1000);
        fs.utimesSync(lockFile, old, old);
        const takeover = await stem.acquireStemLock({ cacheDir: dir, key: 'k2', isCached: () => false, pollMs: 10 });
        assert.ok(takeover, 'stale lock taken over');
        takeover.release();
        stale.release();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('10% segment overlap and time-left estimate', () => {
    assert.equal(dnr.DNR_DEFAULT_OVERLAP, 0.1);
    const eightMin = 481 * 44100;
    assert.equal(dnr.segmentOffsets(eightMin, 0.25).length, 74);
    assert.equal(dnr.segmentOffsets(eightMin).length, 62);
    assert.equal(stem.estimateRemainingSeconds({ startedAt: 0, startDone: 2, done: 12, total: 62, now: 20000 }), 100);
    assert.equal(stem.estimateRemainingSeconds({ startedAt: 0, startDone: 5, done: 5, total: 62, now: 1000 }), null);
    const { formatRemainingVi } = require('../core/stem-separation/options');
    assert.equal(formatRemainingVi(100), 'khoảng 1 phút 40 giây');
    assert.equal(formatRemainingVi(43), 'khoảng 45 giây');
    assert.equal(formatRemainingVi(4), 'dưới 10 giây');
});

test('Kim (Nhanh) engine: chunk STFT -> iSTFT roundtrip and speech + rest = mix', async () => {
    const kim = require('../core/stem-separation/kim-mdx');
    const n = kim.KIM_CHUNK_SAMPLES;
    const L = tone(n, 5), R = tone(n, 6);
    const [l] = kim.chunkWaveform(kim.chunkSpectrogram(L, R));
    // Bins above 3072 of 3841 are dropped by the model layout; the low tones survive exactly.
    assert.ok(snrDb(L, l) > 60, `kim roundtrip ${snrDb(L, l)}`);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kim-test-'));
    try {
        const total = Math.round(kim.KIM_KEEP_SAMPLES * 1.5);
        const mixL = tone(total, 7), mixR = tone(total, 8);
        const buf = Buffer.alloc(total * 8);
        for (let i = 0; i < total; i++) { buf.writeFloatLE(mixL[i], i * 8); buf.writeFloatLE(mixR[i], i * 8 + 4); }
        fs.writeFileSync(path.join(dir, 'mix.f32'), buf);
        const half = async (input) => input.map((v) => v * 0.5); // fake network: "speech" = half the mix
        const res = await kim.separateKimRawStereoFile({ inputRawPath: path.join(dir, 'mix.f32'), outputRawPaths: { speech: path.join(dir, 's.f32'), rest: path.join(dir, 'r.f32') }, runCore: half });
        assert.equal(res.segments, kim.kimChunkCount(total));
        const s = fs.readFileSync(path.join(dir, 's.f32')), r = fs.readFileSync(path.join(dir, 'r.f32'));
        assert.equal(s.length, total * 8);
        let maxErr = 0;
        for (let i = 0; i < total; i++) maxErr = Math.max(maxErr, Math.abs(s.readFloatLE(i * 8) + r.readFloatLE(i * 8) - mixL[i]));
        assert.ok(maxErr < 1e-5, `speech + rest must equal the mix (${maxErr})`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});


test('parallel separation (DSP worker pool) is bit-identical to one thread, both engines', async () => {
    const kim = require('../core/stem-separation/kim-mdx');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stem-par-'));
    const writeMix = (file, n, a, b) => {
        const L = tone(n, a), R = tone(n, b);
        const f = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) { f[i * 2] = L[i] + 0.1 * Math.sin(i * 0.37); f[i * 2 + 1] = R[i]; }
        fs.writeFileSync(file, Buffer.from(f.buffer));
    };
    // A fake network that mixes its inputs non-trivially, so any reordering would show.
    const dnrCore = async (mix, mag) => ({ spec: Float32Array.from({ length: 3 * mag.length }, (_, i) => mag[i % mag.length] * (1 + (i % 7) / 10)), time: Float32Array.from({ length: 3 * mix.length }, (_, i) => mix[i % mix.length] * 0.01) });
    const kimCore = async (input) => input.map((v, i) => v * (0.3 + (i % 5) / 10));
    const read = (file) => fs.readFileSync(file);
    try {
        writeMix(path.join(dir, 'd.f32'), Math.round(SEG * 2.4), 3, 4);
        const runDnr = async (tag, workers) => {
            const outs = { music: path.join(dir, `${tag}m`), sfx: path.join(dir, `${tag}s`), speech: path.join(dir, `${tag}v`) };
            const progress = [];
            await dnr.separateRawStereoFile({ inputRawPath: path.join(dir, 'd.f32'), outputRawPaths: outs, runCore: dnrCore, workers, onProgress: (d) => progress.push(d) });
            assert.deepEqual(progress, progress.slice().sort((a, b) => a - b), 'progress in order');
            return outs;
        };
        const a = await runDnr('one', 0);
        const b = await runDnr('par', 3);
        for (const s of ['music', 'sfx', 'speech']) assert.ok(read(a[s]).equals(read(b[s])), `demucs ${s} differs`);

        writeMix(path.join(dir, 'k.f32'), Math.round(kim.KIM_KEEP_SAMPLES * 3.3), 5, 6);
        const runKim = async (tag, workers) => {
            const outs = { speech: path.join(dir, `${tag}ks`), rest: path.join(dir, `${tag}kr`) };
            await kim.separateKimRawStereoFile({ inputRawPath: path.join(dir, 'k.f32'), outputRawPaths: outs, runCore: kimCore, workers });
            return outs;
        };
        const c = await runKim('one', 0);
        const d = await runKim('par', 3);
        for (const s of ['speech', 'rest']) assert.ok(read(c[s]).equals(read(d[s])), `kim ${s} differs`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('DSP pool: inline fallback with 0 workers, cancellation stops the pipeline', async () => {
    const { createDspPool } = require('../core/stem-separation/dsp-pool');
    const inline = createDspPool(0);
    assert.equal(inline.size, 0);
    const mag = await inline.run('dnrSpec', { left: tone(SEG, 1), right: tone(SEG, 2) });
    assert.equal(mag.length, 4 * 2048 * 374);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stem-cancel-'));
    try {
        const n = Math.round(SEG * 3);
        fs.writeFileSync(path.join(dir, 'm.f32'), Buffer.alloc(n * 8));
        let calls = 0;
        const outs = { music: path.join(dir, 'a'), sfx: path.join(dir, 'b'), speech: path.join(dir, 'c') };
        await assert.rejects(dnr.separateRawStereoFile({
            inputRawPath: path.join(dir, 'm.f32'), outputRawPaths: outs, runCore: identityCore, workers: 2,
            checkpoint: () => { calls += 1; if (calls > 2) throw new Error('Stem separation cancelled.'); },
        }), /cancelled/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
