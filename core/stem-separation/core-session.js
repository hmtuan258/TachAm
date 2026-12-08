// ONNX session for a separation model, run in its own worker thread (core-worker.js) so the
// GPU works while this thread does STFT / iSTFT and I/O. Falls back to an in-thread session when
// a worker cannot be started (or a custom `ort` is injected).
const path = require('path');
const { Worker } = require('worker_threads');

const shortError = (error) => String((error && error.message) || error).split('\n')[0].slice(0, 160);

/**
 * @param {string} modelPath
 * @param {{ providers: string[], log?: (msg: string) => void, ort?: any, inWorker?: boolean }} options
 * @returns {Promise<{ provider: string, inputNames: string[], outputNames: string[],
 *   run: (feeds: Record<string, { data: Float32Array, dims: number[] }>) => Promise<Record<string, Float32Array>>,
 *   release: () => Promise<void> }>}
 *   `run` takes ownership of the feed buffers (they are transferred to the worker).
 */
async function createCoreSession(modelPath, { providers, log = () => {}, ort = null, inWorker = true, sessionOptions = {} }) {
    if (inWorker && !ort) {
        try {
            return await createWorkerSession(modelPath, providers, log, sessionOptions);
        } catch (error) {
            log(`Stem separation: model worker unavailable (${shortError(error)}); running in-thread.`);
        }
    }
    return createInlineSession(modelPath, providers, log, ort || require('onnxruntime-node'), sessionOptions);
}

function createWorkerSession(modelPath, providers, log, sessionOptions = {}) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(path.join(__dirname, 'core-worker.js'), { workerData: { modelPath, providers, sessionOptions } });
        const pending = new Map();
        let nextId = 1;
        let ready = false;
        let onReleased = null;
        const failAll = (error) => {
            pending.forEach(({ reject: rejectRun }) => rejectRun(error));
            pending.clear();
        };
        worker.on('message', (message) => {
            if (message.type === 'log') {
                log(message.message);
            } else if (message.type === 'ready') {
                ready = true;
                resolve({
                    provider: message.provider,
                    inputNames: message.inputNames,
                    outputNames: message.outputNames,
                    run: (feeds) => new Promise((resolveRun, rejectRun) => {
                        const id = nextId++;
                        pending.set(id, { resolve: resolveRun, reject: rejectRun });
                        const transfer = [...new Set(Object.values(feeds).map(({ data }) => data.buffer))];
                        worker.postMessage({ id, feeds }, transfer);
                    }),
                    release: () => new Promise((resolveRelease) => {
                        let done = false;
                        onReleased = () => {
                            if (done) return;
                            done = true;
                            resolveRelease();
                        };
                        worker.postMessage('release');
                        // Wait cleanly for core-worker to finish in-flight session.run() and release;
                        // never call worker.terminate() during native C++ ONNX Runtime inference.
                        setTimeout(() => onReleased && onReleased(), 15000).unref?.();
                    }),
                });
            } else if (message.type === 'failed') {
                worker.terminate().catch(() => {});
                reject(new Error(message.error));
            } else if (message.type === 'released') {
                const done = onReleased;
                onReleased = null;
                if (done) done();
            } else if (message.id) {
                const entry = pending.get(message.id);
                if (!entry) return;
                pending.delete(message.id);
                if (message.error) entry.reject(new Error(message.error));
                else entry.resolve(message.outputs);
            }
        });
        worker.on('error', (error) => {
            failAll(error);
            if (!ready) reject(error);
        });
        worker.on('exit', (code) => {
            failAll(new Error(`Stem separation model worker exited (${code}).`));
            if (!ready) reject(new Error(`Stem separation model worker exited (${code}).`));
        });
    });
}

async function createInlineSession(modelPath, providers, log, ort, sessionOptions = {}) {
    let lastError = null;
    for (const provider of providers) {
        try {
            const session = await ort.InferenceSession.create(modelPath, { ...sessionOptions, executionProviders: [provider] });
            return {
                provider,
                inputNames: session.inputNames,
                outputNames: session.outputNames,
                run: async (feeds) => {
                    const tensors = {};
                    for (const [name, { data, dims }] of Object.entries(feeds)) tensors[name] = new ort.Tensor('float32', data, dims);
                    const result = await session.run(tensors);
                    const outputs = {};
                    for (const name of Object.keys(result)) outputs[name] = result[name].data;
                    return outputs;
                },
                release: async () => { try { await session.release?.(); } catch (_) { } },
            };
        } catch (error) {
            lastError = error;
            log(`Stem separation: ${provider} unavailable (${shortError(error)}).`);
        }
    }
    throw lastError || new Error('No ONNX Runtime provider available.');
}

module.exports = { createCoreSession };
