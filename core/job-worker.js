// Worker thread for one job (based on ClipForge main/stem-separation-worker.js), so the
// Electron main process stays responsive while the separation runs.
// workerData: runSeparationJob params without the callbacks
// Out: { type: 'phase', phase, info } | { type: 'progress', done, total, etaSeconds, etaText }
//      | { type: 'log', message } | { type: 'done', result } | { type: 'error', error, cancelled }
// In: 'cancel'
const { parentPort, workerData } = require('worker_threads');
const { runSeparationJob, friendlyError } = require('./job');
const { createCommandRunner, isCancelError } = require('./run-command');
const { estimateRemainingSeconds, formatRemainingVi } = require('./stem-separation/options');

const commands = createCommandRunner();

parentPort.on('message', (message) => {
    if (message === 'cancel') commands.cancel();
});

// Time-left from the pace since the first segment we saw (cache waits report jumps).
let pace = null;
const onProgress = (done, total) => {
    const now = Date.now();
    if (!pace) pace = { startedAt: now, startDone: done };
    const etaSeconds = estimateRemainingSeconds({ ...pace, done, total, now });
    parentPort.postMessage({ type: 'progress', done, total, etaSeconds, etaText: formatRemainingVi(etaSeconds) });
};

(async () => {
    try {
        const result = await runSeparationJob({
            ...workerData,
            runCommand: commands.run,
            checkpoint: commands.checkpoint,
            log: (message) => parentPort.postMessage({ type: 'log', message }),
            onPhase: (phase, info) => parentPort.postMessage({ type: 'phase', phase, info }),
            onProgress,
        });
        parentPort.postMessage({ type: 'done', result });
    } catch (error) {
        parentPort.postMessage({ type: 'error', error: friendlyError(error), cancelled: isCancelError(error) || commands.isCancelled() });
    }
})();
