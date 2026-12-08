// UVR Kim_Vocal_2 (MDX-Net) vocal separation: speech, and "rest" = mix - speech.
// Mirrors UVR's MDX path: reflect-padded STFT (hann, center) -> model -> iSTFT, in chunks that
// overlap by n_fft / 2 on each side; only the middle of each chunk is kept.
const fs = require('fs');
const { makeFft } = require('./fft');
const { createDspPool, defaultPoolSize } = require('./dsp-pool');
const { createCoreSession } = require('./core-session');

const KIM_SOURCES = Object.freeze(['speech', 'rest']);
const KIM_SAMPLE_RATE = 44100;
const NFFT = 7680;
const HOP = 1024;
const DIM_F = 3072; // frequency bins the model sees (of NFFT / 2 + 1)
const DIM_T = 256; // frames per chunk
const COMPENSATE = 1.009; // Kim_Vocal_2 output gain, from UVR's model table
const CHUNK = HOP * (DIM_T - 1); // 261120 samples
const TRIM = NFFT / 2;
const GEN = CHUNK - 2 * TRIM; // new samples kept per chunk (~5.7 s)
const PLANE = 4 * DIM_F * DIM_T;

const fft = makeFft(NFFT);
const window = new Float64Array(NFFT);
for (let i = 0; i < NFFT; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / NFFT);
const bufRe = new Float64Array(NFFT);
const bufIm = new Float64Array(NFFT);
const outRe = new Float64Array(NFFT);
const outIm = new Float64Array(NFFT);

/**
 * STFT of one stereo chunk (CHUNK samples) into the model input [4, DIM_F, DIM_T]:
 * L re, L im, R re, R im. torch.stft(center=True, pad_mode='reflect'), no normalization.
 */
function chunkSpectrogram(left, right) {
    const tensor = new Float32Array(PLANE);
    const pad = NFFT / 2;
    const reflect = (i) => {
        let j = i - pad;
        if (j < 0) j = -j;
        if (j >= CHUNK) j = 2 * (CHUNK - 1) - j;
        return j;
    };
    for (let t = 0; t < DIM_T; t++) {
        for (let i = 0; i < NFFT; i++) {
            const j = reflect(t * HOP + i);
            bufRe[i] = left[j] * window[i];
            bufIm[i] = right[j] * window[i];
        }
        fft(bufRe, bufIm, outRe, outIm);
        for (let f = 0; f < DIM_F; f++) {
            const g = f === 0 ? 0 : NFFT - f;
            const zr = outRe[f], zi = outIm[f], wr = outRe[g], wi = -outIm[g];
            tensor[(0 * DIM_F + f) * DIM_T + t] = (zr + wr) / 2;
            tensor[(1 * DIM_F + f) * DIM_T + t] = (zi + wi) / 2;
            tensor[(2 * DIM_F + f) * DIM_T + t] = (zi - wi) / 2;
            tensor[(3 * DIM_F + f) * DIM_T + t] = -(zr - wr) / 2;
        }
    }
    return tensor;
}

/** iSTFT of the model output (bins >= DIM_F are zero) back to a stereo chunk. */
function chunkWaveform(tensor) {
    const total = CHUNK + NFFT;
    const accL = new Float64Array(total);
    const accR = new Float64Array(total);
    const wsum = new Float64Array(total);
    for (let t = 0; t < DIM_T; t++) {
        bufRe.fill(0);
        bufIm.fill(0);
        for (let f = 0; f < DIM_F; f++) {
            const lr = tensor[(0 * DIM_F + f) * DIM_T + t], li = tensor[(1 * DIM_F + f) * DIM_T + t];
            const rr = tensor[(2 * DIM_F + f) * DIM_T + t], ri = tensor[(3 * DIM_F + f) * DIM_T + t];
            bufRe[f] = lr - ri;
            bufIm[f] = -(li + rr);
            if (f > 0) {
                bufRe[NFFT - f] = lr + ri;
                bufIm[NFFT - f] = -(-li + rr);
            }
        }
        fft(bufRe, bufIm, outRe, outIm);
        const o = t * HOP;
        for (let i = 0; i < NFFT; i++) {
            const w = window[i];
            accL[o + i] += (outRe[i] / NFFT) * w;
            accR[o + i] += (-outIm[i] / NFFT) * w;
            wsum[o + i] += w * w;
        }
    }
    const left = new Float32Array(CHUNK);
    const right = new Float32Array(CHUNK);
    for (let i = 0; i < CHUNK; i++) {
        const j = i + NFFT / 2;
        const d = wsum[j] > 1e-8 ? wsum[j] : 1;
        left[i] = accL[j] / d;
        right[i] = accR[j] / d;
    }
    return [left, right];
}

function kimChunkCount(numSamples) {
    return Math.ceil(numSamples / GEN);
}

/**
 * Separates a raw interleaved stereo float32 (44.1 kHz) file into `speech` and `rest` raw files.
 * Chunks are independent (no overlap-add), so output is written as each chunk finishes.
 * Parallel like the Demucs engine: STFT / iSTFT in a worker pool, the network in its own worker,
 * a few chunks in flight, output written in chunk order.
 * @param {object} params
 * @param {string} params.inputRawPath
 * @param {{ speech: string, rest: string }} params.outputRawPaths
 * @param {(input: Float32Array) => Promise<Float32Array>} params.runCore model input -> output
 *   (may take ownership of its input)
 * @param {(done: number, total: number) => void} [params.onProgress]
 * @param {() => (void | Promise<void>)} [params.checkpoint]
 * @param {number} [params.workers] DSP worker threads (0 = this thread only)
 */
async function separateKimRawStereoFile({ inputRawPath, outputRawPaths, runCore, onProgress, checkpoint, workers }) {
    const { readStereo, createRawWriter } = require('./demucs-dnr');
    const numSamples = Math.floor(fs.statSync(inputRawPath).size / 8);
    if (numSamples <= 0) throw new Error('Stem separation: empty audio.');
    const total = kimChunkCount(numSamples);
    if (onProgress) onProgress(0, total); // model loaded: UI leaves "loading", ETA starts here
    const inFd = fs.openSync(inputRawPath, 'r');
    const speechFd = fs.openSync(outputRawPaths.speech, 'w');
    const restFd = fs.openSync(outputRawPaths.rest, 'w');
    const pool = createDspPool(workers === undefined ? defaultPoolSize() : workers);
    const writer = createRawWriter();
    try {
        // Chunk c covers signal samples [c * GEN - TRIM, c * GEN - TRIM + CHUNK); zeros outside.
        const startChunk = (c) => {
            const [left, right] = readStereo(inFd, numSamples, c * GEN - TRIM, CHUNK);
            const job = (async () => {
                // left / right are copied to the worker: `rest` below needs them.
                const input = await pool.run('kimSpec', { left, right });
                const output = await runCore(input);
                const [vl, vr] = await pool.run('kimWave', { output }, [output.buffer]);
                return { c, left, right, vl, vr };
            })();
            job.catch(() => {}); // awaited in order below
            return job;
        };
        const finish = ({ c, left, right, vl, vr }) => {
            const keep = Math.min(GEN, numSamples - c * GEN);
            const speech = new Float32Array(keep * 2);
            const rest = new Float32Array(keep * 2);
            for (let i = 0; i < keep; i++) {
                const k = TRIM + i;
                // Double precision until stored, as before (rest uses the unrounded speech).
                const sl = vl[k] * COMPENSATE;
                const sr = vr[k] * COMPENSATE;
                speech[i * 2] = sl;
                speech[i * 2 + 1] = sr;
                rest[i * 2] = left[k] - sl;
                rest[i * 2 + 1] = right[k] - sr;
            }
            writer.write(speechFd, speech);
            writer.write(restFd, rest);
            if (onProgress) onProgress(c + 1, total);
        };

        const inFlightLimit = Math.max(2, pool.size + 2);
        const inFlight = new Map();
        let started = 0;
        for (let c = 0; c < total; c++) {
            while (started < total && started < c + inFlightLimit) {
                if (checkpoint) await checkpoint();
                inFlight.set(started, startChunk(started));
                started++;
            }
            const done = await inFlight.get(c);
            inFlight.delete(c);
            finish(done);
        }
        await writer.finish();
        return { numSamples, segments: total };
    } finally {
        await pool.close();
        await writer.finish().catch(() => {});
        fs.closeSync(inFd);
        fs.closeSync(speechFd);
        fs.closeSync(restFd);
    }
}

/**
 * Opens Kim_Vocal_2, preferring DirectML (GPU) and falling back to CPU.
 * @returns {Promise<{ provider: string, runCore: (input: Float32Array) => Promise<Float32Array>, release: () => any }>}
 */
async function createKimRunner(modelPath, { preferGpu = true, log = () => {}, ort = null, inWorker = true, sessionOptions = {} } = {}) {
    const providers = preferGpu && process.platform === 'win32' ? ['dml', 'cpu'] : ['cpu'];
    const session = await createCoreSession(modelPath, { providers, log, ort, inWorker, sessionOptions });
    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    // Takes ownership of `input` (transferred to the model worker).
    const runCore = async (input) => {
        const out = await session.run({ [inputName]: { data: input, dims: [1, 4, DIM_F, DIM_T] } });
        return out[outputName];
    };
    log(`Stem separation runtime (Nhanh / Kim_Vocal_2): ${session.provider === 'dml' ? 'DirectML (GPU)' : 'CPU'}`);
    return { provider: session.provider, runCore, release: () => session.release() };
}

module.exports = {
    KIM_SOURCES,
    KIM_SAMPLE_RATE,
    KIM_CHUNK_SAMPLES: CHUNK,
    KIM_KEEP_SAMPLES: GEN,
    kimChunkCount,
    chunkSpectrogram,
    chunkWaveform,
    separateKimRawStereoFile,
    createKimRunner,
};
