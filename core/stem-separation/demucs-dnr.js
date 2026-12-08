// Demucs DnR (HTDemucs trained on Divide and Remaster): splits a soundtrack into
// music / sfx / speech. The network core runs in ONNX Runtime; the STFT / iSTFT, segment
// padding and overlap-add that PyTorch demucs does around it are reproduced here.
// Mirrors demucs apply_model(split=True, overlap=0.25, shifts=0) with HTDemucs._spec / _ispec,
// verified against PyTorch at ~50 dB SNR (see scripts/export-demucs-dnr-onnx.py).
const fs = require('fs');
const { makeFft } = require('./fft');
const { createDspPool, defaultPoolSize } = require('./dsp-pool');
const { createCoreSession } = require('./core-session');

const DNR_SAMPLE_RATE = 44100;
const DNR_SOURCES = Object.freeze(['music', 'sfx', 'speech']);
const SEGMENT = 382788; // int(217/25 * 44100): the model's training segment length
const NFFT = 4096;
const HOP = 1024;
const FREQS = 2048; // NFFT / 2 bins (Nyquist dropped)
const FRAMES = Math.ceil(SEGMENT / HOP); // 374
const EDGE_PAD = (HOP / 2) * 3; // 1536
// demucs apply_model uses 0.25. 0.1 needs ~16% fewer segments; the cross-fade stays 0.87s and the
// stems differ from the 0.25 result by only ~19-26 dB SNR (measured on a cooking clip).
const DEFAULT_OVERLAP = 0.1;
const NORM = 1 / Math.sqrt(NFFT); // torch.stft(normalized=True)

const fft = makeFft(NFFT);
const window = new Float64Array(NFFT);
for (let i = 0; i < NFFT; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / NFFT);
const bufRe = new Float64Array(NFFT);
const bufIm = new Float64Array(NFFT);
const outRe = new Float64Array(NFFT);
const outIm = new Float64Array(NFFT);

function reflectIndex(j, n) {
    let k = j;
    while (k < 0 || k >= n) {
        if (k < 0) k = -k;
        if (k >= n) k = 2 * (n - 1) - k;
    }
    return k;
}

// torch reflect padding (pad1d), no edge repeat.
function reflectPad(x, left, right) {
    const n = x.length;
    const out = new Float32Array(left + n + right);
    for (let i = 0; i < out.length; i++) out[i] = x[reflectIndex(i - left, n)];
    return out;
}

/**
 * HTDemucs._spec + _magnitude(cac=True) for one stereo segment of SEGMENT samples.
 * Both channels go through one complex FFT (z = L + iR) and are split afterwards.
 * @returns {Float32Array} CaC tensor [4, FREQS, FRAMES]: L re, L im, R re, R im.
 */
function segmentSpectrogram(left, right) {
    const rightPad = EDGE_PAD + FRAMES * HOP - SEGMENT;
    const pL = reflectPad(reflectPad(left, EDGE_PAD, rightPad), NFFT / 2, NFFT / 2);
    const pR = reflectPad(reflectPad(right, EDGE_PAD, rightPad), NFFT / 2, NFFT / 2);
    const mag = new Float32Array(4 * FREQS * FRAMES);
    for (let k = 0; k < FRAMES; k++) {
        const o = (k + 2) * HOP; // frames [2, 2 + FRAMES) of the centered STFT
        for (let i = 0; i < NFFT; i++) {
            bufRe[i] = pL[o + i] * window[i];
            bufIm[i] = pR[o + i] * window[i];
        }
        fft(bufRe, bufIm, outRe, outIm);
        for (let f = 0; f < FREQS; f++) {
            const g = f === 0 ? 0 : NFFT - f;
            const zr = outRe[f], zi = outIm[f], wr = outRe[g], wi = -outIm[g];
            mag[(0 * FREQS + f) * FRAMES + k] = ((zr + wr) / 2) * NORM;
            mag[(1 * FREQS + f) * FRAMES + k] = ((zi + wi) / 2) * NORM;
            mag[(2 * FREQS + f) * FRAMES + k] = ((zi - wi) / 2) * NORM;
            mag[(3 * FREQS + f) * FRAMES + k] = (-(zr - wr) / 2) * NORM;
        }
    }
    return mag;
}

/**
 * HTDemucs._ispec for one source of the core output (CaC [4, FREQS, FRAMES] at `base`).
 * @returns {[Float32Array, Float32Array]} left / right, SEGMENT samples each
 */
function sourceWaveform(specOut, base) {
    const frames = FRAMES + 4; // two zero frames on each side
    const total = (frames - 1) * HOP + NFFT;
    const accL = new Float64Array(total);
    const accR = new Float64Array(total);
    const wsum = new Float64Array(total);
    const scale = Math.sqrt(NFFT) / NFFT; // undo normalized=True, then the 1/N of the inverse
    for (let j = 0; j < frames; j++) {
        const k = j - 2;
        const o = j * HOP;
        if (k >= 0 && k < FRAMES) {
            bufRe.fill(0);
            bufIm.fill(0);
            for (let f = 0; f < FREQS; f++) {
                const lr = specOut[base + (0 * FREQS + f) * FRAMES + k], li = specOut[base + (1 * FREQS + f) * FRAMES + k];
                const rr = specOut[base + (2 * FREQS + f) * FRAMES + k], ri = specOut[base + (3 * FREQS + f) * FRAMES + k];
                // Y = L + iR; Y[N - f] = conj(L[f]) + i conj(R[f]); inverse via conj -> fft -> conj
                bufRe[f] = lr - ri;
                bufIm[f] = -(li + rr);
                if (f > 0) {
                    bufRe[NFFT - f] = lr + ri;
                    bufIm[NFFT - f] = -(-li + rr);
                }
            }
            fft(bufRe, bufIm, outRe, outIm);
            for (let i = 0; i < NFFT; i++) {
                const w = window[i];
                accL[o + i] += outRe[i] * scale * w;
                accR[o + i] += -outIm[i] * scale * w;
            }
        }
        for (let i = 0; i < NFFT; i++) wsum[o + i] += window[i] * window[i];
    }
    const left = new Float32Array(SEGMENT);
    const right = new Float32Array(SEGMENT);
    for (let i = 0; i < SEGMENT; i++) {
        const s = i + EDGE_PAD + NFFT / 2;
        const d = wsum[s] > 1e-10 ? wsum[s] : 1;
        left[i] = accL[s] / d;
        right[i] = accR[s] / d;
    }
    return [left, right];
}

/**
 * Runs one padded segment through the network.
 * @param {(mix: Float32Array, mag: Float32Array) => Promise<{ spec: Float32Array, time: Float32Array }>} runCore
 * @returns {Promise<Array<[Float32Array, Float32Array]>>} per source (DNR_SOURCES order)
 */
function prepareSegment(left, right) {
    const mag = segmentSpectrogram(left, right);
    const mix = new Float32Array(2 * SEGMENT);
    mix.set(left, 0);
    mix.set(right, SEGMENT);
    return { mix, mag };
}

function finishSegment({ spec, time }) {
    return DNR_SOURCES.map((_, s) => {
        const [l, r] = sourceWaveform(spec, s * 4 * FREQS * FRAMES);
        for (let i = 0; i < SEGMENT; i++) {
            l[i] += time[(s * 2) * SEGMENT + i];
            r[i] += time[(s * 2 + 1) * SEGMENT + i];
        }
        return [l, r];
    });
}

/**
 * Runs one padded segment through the network.
 * @param {(mix: Float32Array, mag: Float32Array) => Promise<{ spec: Float32Array, time: Float32Array }>} runCore
 * @returns {Promise<Array<[Float32Array, Float32Array]>>} per source (DNR_SOURCES order)
 */
async function separateSegment(runCore, left, right) {
    const { mix, mag } = prepareSegment(left, right);
    return finishSegment(await runCore(mix, mag));
}

// Triangle weight used by apply_model to cross-fade overlapping segments.
function segmentWeights() {
    const w = new Float32Array(SEGMENT);
    const half = Math.floor(SEGMENT / 2);
    for (let i = 0; i < half; i++) w[i] = i + 1;
    for (let i = half; i < SEGMENT; i++) w[i] = SEGMENT - i;
    let max = 0;
    for (let i = 0; i < SEGMENT; i++) max = Math.max(max, w[i]);
    for (let i = 0; i < SEGMENT; i++) w[i] /= max;
    return w;
}

function segmentStride(overlap = DEFAULT_OVERLAP) {
    const safe = Math.min(0.5, Math.max(0, Number(overlap) || 0));
    return Math.floor((1 - safe) * SEGMENT);
}

function segmentOffsets(numSamples, overlap = DEFAULT_OVERLAP) {
    const stride = segmentStride(overlap);
    const offsets = [];
    for (let o = 0; o < numSamples; o += stride) offsets.push(o);
    return offsets;
}

const GPU_LOAD_PROFILES = Object.freeze({
    max: Object.freeze({ singleInFlight: false, segmentDelayMs: 0 }),
    balanced: Object.freeze({ singleInFlight: true, segmentDelayMs: 150 }),
    low: Object.freeze({ singleInFlight: true, segmentDelayMs: 350 }),
});

function resolveGpuLoad(gpuLoad) {
    return GPU_LOAD_PROFILES[gpuLoad] || GPU_LOAD_PROFILES.max;
}

/**
 * Separates a raw interleaved stereo float32 (44.1 kHz) file into one raw interleaved file per
 * source. Streams through the input and flushes finished output as it goes, so memory stays
 * around a few segments regardless of duration.
 *
 * Parallel: segments are read here, their STFT / iSTFT run in a worker pool (dsp-pool) and the
 * network in its own worker (runCore from createDnrRunner), with a few segments in flight. The
 * overlap-add stays here, in segment order, so the result is the same as one segment at a time.
 * @param {object} params
 * @param {string} params.inputRawPath
 * @param {Record<string, string>} params.outputRawPaths keyed by source name
 * @param {(mix: Float32Array, mag: Float32Array) => Promise<{ spec: Float32Array, time: Float32Array }>} params.runCore
 *   may take ownership of (transfer) its inputs
 * @param {(done: number, total: number) => void} [params.onProgress]
 * @param {() => (void | Promise<void>)} [params.checkpoint] throws to cancel between segments
 * @param {number} [params.overlap] fraction of each segment shared with the next (0..0.5)
 * @param {number} [params.workers] DSP worker threads (0 = this thread only)
 * @param {'max' | 'balanced' | 'low'} [params.gpuLoad] GPU pacing profile
 */
async function separateRawStereoFile({ inputRawPath, outputRawPaths, runCore, onProgress, checkpoint, overlap = DEFAULT_OVERLAP, workers, gpuLoad = 'max' }) {
    const numSamples = Math.floor(fs.statSync(inputRawPath).size / 8);
    if (numSamples <= 0) throw new Error('Stem separation: empty audio.');
    const inFd = fs.openSync(inputRawPath, 'r');
    const outFds = DNR_SOURCES.map((name) => fs.openSync(outputRawPaths[name], 'w'));
    const pool = createDspPool(workers === undefined ? defaultPoolSize() : workers);
    const writer = createRawWriter();
    try {
        const weights = segmentWeights();
        const offsets = segmentOffsets(numSamples, overlap);
        const stride = segmentStride(overlap);
        // Model is loaded: report 0/N so the UI leaves "loading" and the ETA clock starts here.
        if (onProgress) onProgress(0, offsets.length);
        // Accumulators cover [base, base + SEGMENT + stride); everything before the next
        // segment's start is final once the current segment is added.
        const span = SEGMENT + stride;
        let base = 0;
        const acc = DNR_SOURCES.map(() => [new Float32Array(span), new Float32Array(span)]);
        const sumW = new Float32Array(span);

        const flush = (upTo) => {
            const count = upTo - base;
            if (count <= 0) return;
            DNR_SOURCES.forEach((_, s) => {
                const [aL, aR] = acc[s];
                const out = new Float32Array(count * 2); // interleaved L R (little-endian float32)
                for (let i = 0; i < count; i++) {
                    const d = sumW[i] > 0 ? sumW[i] : 1;
                    out[i * 2] = aL[i] / d;
                    out[i * 2 + 1] = aR[i] / d;
                }
                writer.write(outFds[s], out);
                aL.copyWithin(0, count); aL.fill(0, span - count);
                aR.copyWithin(0, count); aR.fill(0, span - count);
            });
            sumW.copyWithin(0, count);
            sumW.fill(0, span - count);
            base = upTo;
        };

        // Read segment c (TensorChunk.padded: window centered on the chunk, zeros only outside
        // the signal) and run it through STFT -> network -> iSTFT off this thread.
        const startSegment = (c) => {
            const offset = offsets[c];
            const chunkLen = Math.min(numSamples - offset, SEGMENT);
            const delta = SEGMENT - chunkLen;
            const start = offset - Math.floor(delta / 2);
            const [left, right] = readStereo(inFd, numSamples, start, SEGMENT);
            const mix = new Float32Array(2 * SEGMENT);
            mix.set(left, 0);
            mix.set(right, SEGMENT);
            const meta = { c, offset, chunkLen, trim: Math.floor(delta / 2) };
            const job = (async () => {
                const mag = await pool.run('dnrSpec', { left, right }, [left.buffer, right.buffer]);
                const { spec, time } = await runCore(mix, mag);
                const sources = await pool.run('dnrFinish', { spec, time }, [...new Set([spec.buffer, time.buffer])]);
                return { meta, sources };
            })();
            job.catch(() => {}); // awaited in order below; avoid unhandled rejections when cancelled
            return job;
        };

        // Add a finished segment (center_trim back to chunkLen) and write out what is final.
        const accumulate = (meta, sources) => {
            const at = meta.offset - base;
            sources.forEach(([l, r], s) => {
                const [aL, aR] = acc[s];
                for (let i = 0; i < meta.chunkLen; i++) {
                    aL[at + i] += weights[i] * l[meta.trim + i];
                    aR[at + i] += weights[i] * r[meta.trim + i];
                }
            });
            for (let i = 0; i < meta.chunkLen; i++) sumW[at + i] += weights[i];
            flush(meta.c + 1 < offsets.length ? offsets[meta.c + 1] : numSamples);
            if (onProgress) onProgress(meta.c + 1, offsets.length);
        };

        // Keep the GPU fed: one segment per DSP worker plus a couple queued at the network,
        // or throttle to sequential + cooldown delay when gpuLoad is 'balanced' / 'low'.
        const loadProfile = resolveGpuLoad(gpuLoad);
        const inFlightLimit = loadProfile.singleInFlight ? 1 : Math.max(2, pool.size + 2);
        const inFlight = new Map();
        let started = 0;
        for (let c = 0; c < offsets.length; c++) {
            while (started < offsets.length && started < c + inFlightLimit) {
                if (checkpoint) await checkpoint();
                inFlight.set(started, startSegment(started));
                started++;
            }
            const { meta, sources } = await inFlight.get(c);
            inFlight.delete(c);
            accumulate(meta, sources);
            if (loadProfile.segmentDelayMs > 0 && c + 1 < offsets.length) {
                if (checkpoint) await checkpoint();
                await new Promise((resolve) => setTimeout(resolve, loadProfile.segmentDelayMs));
            }
        }
        flush(numSamples);
        await writer.finish();
        return { numSamples, segments: offsets.length };
    } finally {
        await pool.close();
        await writer.finish().catch(() => {});
        fs.closeSync(inFd);
        outFds.forEach((fd) => fs.closeSync(fd));
    }
}

/**
 * Reads `length` stereo frames starting at frame `start` of a raw interleaved float32 file, with
 * zeros outside [0, numSamples).
 * @returns {[Float32Array, Float32Array]}
 */
function readStereo(fd, numSamples, start, length) {
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    const readFrom = Math.max(0, start);
    const readTo = Math.min(numSamples, start + length);
    if (readTo > readFrom) {
        const frames = new Float32Array((readTo - readFrom) * 2);
        fs.readSync(fd, new Uint8Array(frames.buffer), 0, frames.byteLength, readFrom * 8);
        for (let j = 0, i = readFrom - start; j < frames.length; j += 2, i++) {
            left[i] = frames[j];
            right[i] = frames[j + 1];
        }
    }
    return [left, right];
}

/**
 * Ordered async writes, so a slow disk does not stall the separation thread.
 * write(fd, Float32Array) queues; finish() waits for everything and rethrows the first error.
 */
function createRawWriter() {
    let chain = Promise.resolve();
    let failure = null;
    return {
        write(fd, data) {
            const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            chain = chain.then(() => (failure ? null : new Promise((resolve) => {
                const writeAll = (offset) => fs.write(fd, bytes, offset, bytes.length - offset, null, (error, written) => {
                    if (error) { failure = failure || error; resolve(); return; }
                    if (offset + written < bytes.length) writeAll(offset + written);
                    else resolve();
                });
                writeAll(0);
            })));
        },
        async finish() {
            await chain;
            if (failure) throw failure;
        },
    };
}

if (new Uint8Array(new Float32Array([1]).buffer)[3] !== 0x3f) {
    throw new Error('Stem separation expects a little-endian CPU (raw float32 files are little-endian).');
}

/**
 * Opens the ONNX core, preferring DirectML (GPU) and falling back to CPU when the
 * session cannot be created.
 * @param {string} modelPath
 * @param {{ preferGpu?: boolean, log?: (msg: string) => void, ort?: any }} [options]
 */
async function createDnrRunner(modelPath, { preferGpu = true, log = () => {}, ort = null, inWorker = true, sessionOptions = {} } = {}) {
    const providers = preferGpu && process.platform === 'win32' ? ['dml', 'cpu'] : ['cpu'];
    const session = await createCoreSession(modelPath, { providers, log, ort, inWorker, sessionOptions });
    // Takes ownership of mix / mag (transferred to the model worker).
    const runCore = async (mix, mag) => {
        const out = await session.run({
            mix: { data: mix, dims: [1, 2, SEGMENT] },
            mag: { data: mag, dims: [1, 4, FREQS, FRAMES] },
        });
        return { spec: out.spec_out, time: out.time_out };
    };
    log(`Stem separation runtime: ${session.provider === 'dml' ? 'DirectML (GPU)' : 'CPU'}`);
    return { provider: session.provider, runCore, release: () => session.release() };
}

module.exports = {
    DNR_SAMPLE_RATE,
    DNR_SOURCES,
    DNR_SEGMENT_SAMPLES: SEGMENT,
    DNR_DEFAULT_OVERLAP: DEFAULT_OVERLAP,
    segmentStride,
    segmentSpectrogram,
    sourceWaveform,
    finishSegment,
    separateSegment,
    readStereo,
    createRawWriter,
    segmentOffsets,
    resolveGpuLoad,
    separateRawStereoFile,
    createDnrRunner,
};
