// Worker thread that owns one ONNX Runtime session. onnxruntime-node runs inference on the
// calling thread, so keeping the session here lets the separation's STFT / iSTFT (dsp-pool)
// and file I/O run while the GPU works.
// workerData: { modelPath, providers: ['dml', 'cpu'], sessionOptions? }
// In:  { id, feeds: { name: { data: Float32Array, dims: number[] } } } | 'release'
// Out: { type: 'log', message } | { type: 'ready', provider, inputNames, outputNames }
//      | { type: 'failed', error } | { id, outputs: { name: Float32Array } } | { id, error }
const { parentPort, workerData } = require('worker_threads');
const ort = require('onnxruntime-node');

let session = null;
let releaseRequested = false;
let queue = Promise.resolve();

const shortError = (error) => String((error && error.message) || error).split('\n')[0].slice(0, 160);

async function doRelease() {
    try { if (session && session.release) await session.release(); } catch (_) { }
    session = null;
    parentPort.postMessage({ type: 'released' });
    parentPort.close();
}

(async () => {
    let lastError = null;
    for (const provider of workerData.providers) {
        try {
            session = await ort.InferenceSession.create(workerData.modelPath, { ...(workerData.sessionOptions || {}), executionProviders: [provider] });
            parentPort.postMessage({ type: 'ready', provider, inputNames: session.inputNames, outputNames: session.outputNames });
            return;
        } catch (error) {
            lastError = error;
            parentPort.postMessage({ type: 'log', message: `Stem separation: ${provider} unavailable (${shortError(error)}).` });
        }
    }
    parentPort.postMessage({ type: 'failed', error: shortError(lastError || 'No ONNX Runtime provider available.') });
})();

parentPort.on('message', (message) => {
    if (message === 'release') {
        releaseRequested = true;
        queue = queue.then(doRelease);
        return;
    }
    const { id, feeds } = message;
    queue = queue.then(async () => {
        if (releaseRequested || !session) {
            parentPort.postMessage({ id, error: 'Stem separation session released.' });
            return;
        }
        try {
            const tensors = {};
            for (const [name, { data, dims }] of Object.entries(feeds)) tensors[name] = new ort.Tensor('float32', data, dims);
            const result = await session.run(tensors);
            const outputs = {};
            for (const name of Object.keys(result)) outputs[name] = result[name].data;
            const transfer = [...new Set(Object.values(outputs).map((data) => data.buffer))];
            try {
                parentPort.postMessage({ id, outputs }, transfer);
            } catch (_) {
                parentPort.postMessage({ id, outputs }); // buffers not detachable: copy instead
            }
        } catch (error) {
            parentPort.postMessage({ id, error: shortError(error) });
        }
    });
});
