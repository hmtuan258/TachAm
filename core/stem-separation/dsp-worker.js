// Worker for dsp-pool.js: runs one STFT / iSTFT op per message.
// In: { id, op, args }  Out: { id, result } (buffers transferred) | { id, error }
const { parentPort } = require('worker_threads');
const { OPS } = require('./dsp-pool');

parentPort.on('message', ({ id, op, args }) => {
    try {
        const { result, transfer } = OPS[op](args);
        parentPort.postMessage({ id, result }, transfer);
    } catch (error) {
        parentPort.postMessage({ id, error: String((error && error.message) || error) });
    }
});
