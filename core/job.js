// One app job: separate the source (or reuse its cached stems) and export the chosen component.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ensureSeparatedStems, getStemEngine } = require('./stem-separation');
const { resolveJobPlan, COMPONENTS } = require('./components');
const { exportStem, exportMergedStems, normalizeFormat } = require('./export');
const { planThreads } = require('./threads');
const { isCancelError } = require('./run-command');
const { createPyTorchDnrRunner } = require('./pytorch-runner');

/**
 * @param {object} p
 * @param {string} p.inputPath
 * @param {'speech' | 'music' | 'sfx'} [p.component]
 * @param {Array<'speech' | 'music' | 'sfx'>} [p.components]
 * @param {boolean} [p.merge]
 * @param {'standard' | 'fast'} [p.mode]
 * @param {'wav' | 'flac' | 'm4a'} [p.format]
 * @param {string} [p.outputDir] default: the input's folder
 * @param {boolean} [p.useGpu] try DirectML first (falls back to CPU)
 * @param {string} p.ffmpegPath
 * @param {string} p.modelsDir
 * @param {string} p.cacheDir
 * @param {(cmd: string, args: string[]) => Promise<any>} p.runCommand
 * @param {() => void} [p.checkpoint] throws to cancel
 * @param {(phase: 'prepare' | 'separate' | 'export', info?: object) => void} [p.onPhase]
 * @param {(done: number, total: number) => void} [p.onProgress]
 * @param {(msg: string) => void} [p.log]
 * @param {ReturnType<typeof planThreads>} [p.threads]
 * @param {Function} [p.createRunner] injectable for tests
 */
async function runSeparationJob({
    inputPath, component, components, merge = false, mode = 'standard', format = 'wav', outputDir, useGpu = false, gpuLoad = 'max',
    runtime = 'onnx', pythonPath = null,
    ffmpegPath, modelsDir, cacheDir, runCommand, checkpoint = () => {},
    onPhase = () => {}, onProgress, log = () => {}, threads, createRunner, overlap,
}) {
    if (!inputPath || !fs.existsSync(inputPath)) throw new Error('Không tìm thấy file đầu vào.');
    const plan = resolveJobPlan({ component, components, mode, merge });
    if (overlap !== undefined) plan.overlap = overlap; // tuning (cli --overlap)
    const def = getStemEngine(plan.engine);
    const modelPath = path.join(modelsDir, def.modelFileName);
    if (!fs.existsSync(modelPath)) throw new Error(`Thiếu model ${def.modelFileName} trong thư mục models.`);
    const t = threads || planThreads({ gpu: useGpu });
    const startedAt = Date.now();

    onPhase('prepare', { plan, threads: t });
    let separating = false;
    const runnerFactory = createRunner || (runtime === 'pytorch'
        ? (mPath, opts) => createPyTorchDnrRunner(mPath, { pythonPath, log: opts && opts.log })
        : null);
    const separation = await ensureSeparatedStems({
        inputPath, ffmpegPath, modelPath, cacheDir, runCommand, log, checkpoint,
        taskId: crypto.randomBytes(4).toString('hex'),
        engine: plan.engine, preferGpu: useGpu, createRunner: runnerFactory,
        workers: t.dspWorkers, sessionOptions: t.sessionOptions, overlap: plan.overlap, gpuLoad,
        onProgress: (done, total) => {
            if (!separating) {
                separating = true;
                onPhase('separate', { plan, threads: t });
            }
            if (onProgress) onProgress(done, total);
        },
    });
    const separatedAt = Date.now();

    checkpoint();
    onPhase('export', { plan });
    const targetDir = outputDir || path.dirname(inputPath);
    const normFormat = normalizeFormat(format);
    const outputPath = plan.merge && plan.stems.length > 1
        ? await exportMergedStems({
            stemPaths: plan.stems.map((s) => separation.paths[s]),
            inputPath,
            outputDir: targetDir,
            tag: plan.tag,
            format: normFormat,
            ffmpegPath,
            runCommand,
        })
        : await exportStem({
            stemPath: separation.paths[plan.stem],
            inputPath,
            outputDir: targetDir,
            tag: plan.tag,
            format: normFormat,
            ffmpegPath,
            runCommand,
        });
    const doneAt = Date.now();
    return {
        outputPath,
        plan,
        cacheHit: separation.cacheHit,
        provider: separation.provider || null,
        threads: t,
        seconds: (doneAt - startedAt) / 1000,
        separateSeconds: (separatedAt - startedAt) / 1000,
        exportSeconds: (doneAt - separatedAt) / 1000,
    };
}

/** Message for the UI (Vietnamese). */
function friendlyError(error) {
    const message = String((error && error.message) || error || '');
    if (isCancelError(error)) return 'Đã huỷ.';
    if (/no decodable audio|empty audio/i.test(message)) return 'File này không có âm thanh đọc được.';
    if (/ENOENT/.test(message) && /ffmpeg/i.test(message)) return 'Không tìm thấy ffmpeg đi kèm ứng dụng.';
    if (/^ffmpeg(\.exe)? exited/i.test(message)) return `ffmpeg không xử lý được file (${message.replace(/^.*?: /, '')}).`;
    if (/ENOSPC/.test(message)) return 'Ổ đĩa đầy, không ghi được file tạm.';
    return message;
}

module.exports = { runSeparationJob, friendlyError };
