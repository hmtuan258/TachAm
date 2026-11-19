#!/usr/bin/env node
// Command-line run of one job (tests / benchmarks), with plain Node:
//   node cli.js <file> [--component speech|music|sfx] [--mode standard|fast] [--format wav|flac|m4a]
//                      [--gpu] [--out <dir>] [--dsp N] [--onnx N] [--fresh] [--json]
// --fresh separates into a new temp cache (no reuse), for timing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runSeparationJob, friendlyError } = require('./core/job');
const { createCommandRunner } = require('./core/run-command');
const { planThreads } = require('./core/threads');
const { probeMedia } = require('./core/probe');
const { resolveStemCacheDir } = require('./core/stem-separation');

function parseArgs(argv) {
    const args = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) { args._.push(a); continue; }
        const key = a.slice(2);
        if (['gpu', 'fresh', 'json'].includes(key)) args[key] = true;
        else args[key] = argv[++i];
    }
    return args;
}

function defaultFfmpeg() {
    const bundled = path.join(__dirname, 'resources', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    return process.env.TACHAM_FFMPEG || (fs.existsSync(bundled) ? bundled : 'ffmpeg');
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const inputPath = args._[0];
    if (!inputPath) {
        console.error('Dùng: node cli.js <file> [--component speech|music|sfx] [--mode standard|fast] [--format wav|flac|m4a] [--gpu] [--out dir] [--dsp N] [--onnx N] [--fresh] [--json]');
        process.exit(2);
    }
    const ffmpegPath = defaultFfmpeg();
    const threads = planThreads({
        gpu: !!args.gpu,
        dspWorkers: args.dsp !== undefined ? Number(args.dsp) : undefined,
        onnxThreads: args.onnx !== undefined ? Number(args.onnx) : undefined,
    });
    const freshDir = args.fresh ? fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-bench-')) : null;
    const cacheDir = freshDir || resolveStemCacheDir(os.tmpdir());
    const commands = createCommandRunner();
    process.on('SIGINT', () => commands.cancel());
    const info = await probeMedia(ffmpegPath, inputPath);
    const logs = [];
    try {
        const result = await runSeparationJob({
            inputPath,
            component: args.component || 'speech',
            mode: args.mode || 'standard',
            format: args.format || 'wav',
            outputDir: args.out,
            useGpu: !!args.gpu,
            ffmpegPath,
            modelsDir: process.env.TACHAM_MODELS || path.join(__dirname, 'models'),
            cacheDir,
            runCommand: commands.run,
            checkpoint: commands.checkpoint,
            threads,
            overlap: args.overlap !== undefined ? Number(args.overlap) : undefined,
            log: (m) => { logs.push(m); if (!args.json) console.error(m); },
            onProgress: (d, t) => { if (!args.json) process.stderr.write(`\r${d}/${t} đoạn`); },
        });
        if (!args.json) process.stderr.write('\n');
        const summary = {
            input: path.basename(inputPath),
            durationSec: info.durationSec,
            component: result.plan.component,
            engine: result.plan.engine,
            provider: result.provider,
            cpus: threads.logical,
            dspWorkers: threads.dspWorkers,
            onnxThreads: threads.onnxThreads,
            cacheHit: result.cacheHit,
            seconds: Number(result.seconds.toFixed(2)),
            separateSeconds: Number(result.separateSeconds.toFixed(2)),
            exportSeconds: Number(result.exportSeconds.toFixed(2)),
            realtimeFactor: info.durationSec ? Number((result.separateSeconds / info.durationSec).toFixed(3)) : null,
            output: result.outputPath,
        };
        console.log(args.json ? JSON.stringify(summary) : summary);
    } catch (error) {
        console.error(`Lỗi: ${friendlyError(error)}`);
        process.exitCode = 1;
    } finally {
        if (freshDir) fs.rmSync(freshDir, { recursive: true, force: true });
    }
}

main();
