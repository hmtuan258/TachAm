// How many threads each part of the separation gets, from the machine's core count.
//   dspWorkers - worker_threads for STFT / iSTFT (dsp-pool)
//   onnxThreads - ONNX Runtime intra-op threads for the network (the heavy part on CPU)
// On CPU the network dominates, so it gets most cores and the DSP pool a few. With a GPU the
// network runs on the card and the CPU only does DSP, so the pool is sized like ClipForge's.
const os = require('os');

function cpuCount() {
    const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus() || []).length;
    return Math.max(1, n || 1);
}

/**
 * @param {{ logical?: number, gpu?: boolean, dspWorkers?: number, onnxThreads?: number }} [options]
 *   dspWorkers / onnxThreads override the computed values (benchmarks)
 * @returns {{ logical: number, dspWorkers: number, onnxThreads: number, sessionOptions: object }}
 */
function planThreads({ logical = cpuCount(), gpu = false, dspWorkers, onnxThreads } = {}) {
    const n = Math.max(1, Math.floor(Number(logical) || 1));
    // Measured on 16 logical / 8 physical cores, 2 min of audio (CPU): network on 16 threads 60 s,
    // 12 threads 53 s, 8 threads 49 s (hyper-threads only add contention); DSP 4-6 workers best.
    // So the network gets about the physical cores (N/2) and the DSP pool about a third.
    let dsp;
    if (gpu) dsp = Math.max(1, Math.min(4, n - 2));
    else dsp = n <= 2 ? 0 : Math.max(1, Math.min(6, Math.floor(n / 3)));
    if (Number.isInteger(dspWorkers) && dspWorkers >= 0) dsp = dspWorkers;
    let onnx = Math.max(1, Math.ceil(n / 2));
    if (Number.isInteger(onnxThreads) && onnxThreads > 0) onnx = onnxThreads;
    return {
        logical: n,
        dspWorkers: dsp,
        onnxThreads: onnx,
        // One graph at a time, all its ops split over `onnx` threads.
        sessionOptions: { intraOpNumThreads: onnx, interOpNumThreads: 1, executionMode: 'sequential' },
    };
}

module.exports = { cpuCount, planThreads };
