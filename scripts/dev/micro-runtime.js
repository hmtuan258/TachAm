// Node vs Electron: time STFT (JS) and ONNX segment runs; each step appended to a file.
//   node scripts/dev/micro-runtime.js <out.txt>
//   ELECTRON_RUN_AS_NODE=1 electron scripts/dev/micro-runtime.js <out.txt>
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const out = process.argv[2];
const threads = Number(process.argv[3] || 8);
const log = (o) => fs.appendFileSync(out, JSON.stringify({ runtime: process.versions.electron ? 'electron' : 'node', ...o }) + '\n');
const dnr = require(path.join(root, 'core/stem-separation/demucs-dnr'));
const SEG = dnr.DNR_SEGMENT_SAMPLES;
const L = new Float32Array(SEG).map((_, i) => Math.sin(i / 7)), R = L.slice();
let t = Date.now();
for (let i = 0; i < 3; i++) dnr.segmentSpectrogram(L, R);
log({ stftMsPerSeg: (Date.now() - t) / 3 });
const ort = require(path.join(root, 'node_modules/onnxruntime-node'));
(async () => {
    t = Date.now();
    const s = await ort.InferenceSession.create(path.join(root, 'models/demucs-dnr-v1.onnx'), { executionProviders: ['cpu'], intraOpNumThreads: threads, interOpNumThreads: 1, executionMode: 'sequential' });
    log({ sessionMs: Date.now() - t });
    for (let i = 0; i < 3; i++) {
        const mix = new ort.Tensor('float32', new Float32Array(2 * SEG), [1, 2, SEG]);
        const mag = new ort.Tensor('float32', new Float32Array(4 * 2048 * 374), [1, 4, 2048, 374]);
        t = Date.now();
        await s.run({ mix, mag });
        log({ onnxRun: i, threads, ms: Date.now() - t });
    }
    process.exit(0);
})();
