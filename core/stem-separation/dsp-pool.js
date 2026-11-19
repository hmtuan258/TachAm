// Pool of worker threads for the separation's CPU-heavy steps (STFT in, iSTFT out). Each op is
// the same function the single-threaded path uses, so results are bit-identical; only where it
// runs changes. Without workers (size 0, or they fail to start) ops run inline.
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

// Ops: name -> (args) => { result, transfer }. Modules are required lazily (they require this file).
const OPS = {
    dnrSpec: ({ left, right }) => {
        const mag = require('./demucs-dnr').segmentSpectrogram(left, right);
        return { result: mag, transfer: [mag.buffer] };
    },
    dnrFinish: ({ spec, time }) => {
        const sources = require('./demucs-dnr').finishSegment({ spec, time });
        return { result: sources, transfer: sources.flat().map((channel) => channel.buffer) };
    },
    kimSpec: ({ left, right }) => {
        const input = require('./kim-mdx').chunkSpectrogram(left, right);
        return { result: input, transfer: [input.buffer] };
    },
    kimWave: ({ output }) => {
        const [left, right] = require('./kim-mdx').chunkWaveform(output);
        return { result: [left, right], transfer: [left.buffer, right.buffer] };
    },
};

function runOpInline(op, args) {
    return OPS[op](args).result;
}

/** Workers to use: leave a couple of threads for the UI, ffmpeg and the model worker. */
function defaultPoolSize() {
    const cpus = (os.cpus() || []).length || 2;
    return Math.max(1, Math.min(4, cpus - 2));
}

/**
 * @param {number} [size]
 * @returns {{ size: number, run: (op: string, args: object, transfer?: ArrayBuffer[]) => Promise<any>, close: () => Promise<void> }}
 *   `run` takes ownership of `transfer` buffers.
 */
function createDspPool(size = defaultPoolSize()) {
    const workers = [];
    const pending = new Map();
    let nextId = 1;
    let closed = false;
    const fail = (error) => {
        pending.forEach(({ reject }) => reject(error));
        pending.clear();
    };
    try {
        for (let i = 0; i < size; i++) {
            const worker = new Worker(path.join(__dirname, 'dsp-worker.js'));
            const slot = { worker, busy: 0 };
            worker.on('message', ({ id, result, error }) => {
                const entry = pending.get(id);
                if (!entry) return;
                pending.delete(id);
                entry.slot.busy -= 1;
                if (error) entry.reject(new Error(error));
                else entry.resolve(result);
            });
            worker.on('error', (error) => fail(error));
            worker.on('exit', (code) => { if (!closed) fail(new Error(`Stem separation DSP worker exited (${code}).`)); });
            worker.unref();
            workers.push(slot);
        }
    } catch (_) {
        workers.forEach(({ worker }) => worker.terminate().catch(() => {}));
        workers.length = 0;
    }

    if (workers.length === 0) {
        // Inline fallback: same ops on this thread.
        return {
            size: 0,
            run: async (op, args) => runOpInline(op, args),
            close: async () => {},
        };
    }

    return {
        size: workers.length,
        run: (op, args, transfer = []) => new Promise((resolve, reject) => {
            if (closed) {
                reject(new Error('Stem separation DSP pool is closed.'));
                return;
            }
            // Least busy worker.
            const slot = workers.reduce((best, current) => (current.busy < best.busy ? current : best));
            const id = nextId++;
            slot.busy += 1;
            pending.set(id, { resolve, reject, slot });
            slot.worker.postMessage({ id, op, args }, transfer);
        }),
        close: async () => {
            if (closed) return;
            closed = true;
            fail(new Error('Stem separation DSP pool is closed.'));
            await Promise.all(workers.map(({ worker }) => worker.terminate().catch(() => {})));
        },
    };
}

module.exports = { OPS, createDspPool, defaultPoolSize, runOpInline };
