// Tests for TachAm's own core (threads, component plan, export, probe, job) with a fake network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { planThreads } = require('../core/threads');
const { resolveJobPlan, COMPONENTS } = require('../core/components');
const { uniqueOutputPath, buildExportArgs, buildMergeArgs, normalizeFormat } = require('../core/export');
const { parseProbeOutput, probeMedia } = require('../core/probe');
const { runSeparationJob, friendlyError } = require('../core/job');
const { createCommandRunner } = require('../core/run-command');
const dnr = require('../core/stem-separation/demucs-dnr');
const kim = require('../core/stem-separation/kim-mdx');

const ROOT = path.join(__dirname, '..');
const FFMPEG = process.env.TACHAM_FFMPEG || path.join(ROOT, 'resources', 'ffmpeg', 'ffmpeg.exe');
const hasFfmpeg = fs.existsSync(FFMPEG);

test('threads: CPU gives the network most cores, DSP pool a few; GPU sizes the pool like ClipForge', () => {
    assert.deepEqual([1, 2, 4, 8, 16, 32].map((n) => [planThreads({ logical: n }).dspWorkers, planThreads({ logical: n }).onnxThreads]),
        [[0, 1], [0, 1], [1, 2], [2, 4], [5, 8], [6, 16]]);
    assert.equal(planThreads({ logical: 16, gpu: true }).dspWorkers, 4);
    assert.equal(planThreads({ logical: 3, gpu: true }).dspWorkers, 1);
    const custom = planThreads({ logical: 16, dspWorkers: 2, onnxThreads: 8 });
    assert.deepEqual([custom.dspWorkers, custom.onnxThreads], [2, 8]);
    assert.deepEqual(custom.sessionOptions, { intraOpNumThreads: 8, interOpNumThreads: 1, executionMode: 'sequential' });
    assert.ok(planThreads().logical >= 1, 'defaults to this machine');
});

test('component plan: both modes run Demucs for every component; Nhanh = 2% segment overlap', () => {
    for (const component of ['speech', 'music', 'sfx']) {
        assert.deepEqual(resolveJobPlan({ component }), {
            component,
            components: [component],
            merge: false,
            mode: 'standard',
            engine: 'demucs',
            stem: component,
            stems: [component],
            tag: COMPONENTS[component].fileTag,
            overlap: undefined,
        });
        assert.deepEqual(resolveJobPlan({ component, mode: 'fast' }), {
            component,
            components: [component],
            merge: false,
            mode: 'fast',
            engine: 'demucs',
            stem: component,
            stems: [component],
            tag: COMPONENTS[component].fileTag,
            overlap: 0.02,
        });
    }
    const mergedPlan = resolveJobPlan({ components: ['speech', 'sfx', 'speech'], merge: true });
    assert.deepEqual(mergedPlan.stems, ['speech', 'sfx']);
    assert.equal(mergedPlan.merge, true);
    assert.equal(mergedPlan.tag, 'Lời nói + ASMR - SFX');

    const eightMin = 481 * 44100;
    assert.equal(dnr.segmentOffsets(eightMin, 0.02).length, 57, 'Nhanh: 57 segments for 8 min');
    assert.equal(dnr.segmentOffsets(eightMin).length, 62, 'Chuẩn: 62 segments');
    assert.deepEqual(dnr.resolveGpuLoad('max'), { singleInFlight: false, segmentDelayMs: 0 });
    assert.deepEqual(dnr.resolveGpuLoad('balanced'), { singleInFlight: true, segmentDelayMs: 150 });
    assert.deepEqual(dnr.resolveGpuLoad('low'), { singleInFlight: true, segmentDelayMs: 350 });
    assert.throws(() => resolveJobPlan({ component: 'vocals' }), /không hợp lệ/);
});

test('export: names never overwrite, args per format', () => {
    const taken = new Set([path.join('out', 'clip - Lời nói.wav'), path.join('out', 'clip - Lời nói (2).wav')]);
    assert.equal(uniqueOutputPath('out', 'C:/v/clip.mp4', 'Lời nói', 'wav', (p) => taken.has(p)), path.join('out', 'clip - Lời nói (3).wav'));
    assert.equal(path.basename(uniqueOutputPath('out', 'C:/v/a"b?.mp4', 'Nhạc nền', 'm4a', () => false)), 'a_b_ - Nhạc nền.m4a');
    assert.deepEqual(buildExportArgs('s.flac', 'o.wav', 'wav').slice(-3), ['-c:a', 'pcm_s16le', 'o.wav']);
    assert.ok(buildExportArgs('s.flac', 'o.m4a', 'm4a').includes('aac'));
    assert.equal(buildExportArgs('s.flac', 'o.flac', 'flac'), null, 'FLAC is the cached stem copied as is');
    const mergeArgs = buildMergeArgs(['a.flac', 'b.flac'], 'o.wav', 'wav');
    assert.ok(mergeArgs.includes('[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[outa]'));
    assert.deepEqual(buildMergeArgs(['a.flac', 'b.flac'], 'o.flac', 'flac').slice(-3), ['-c:a', 'flac', 'o.flac']);
    assert.equal(normalizeFormat('mp3'), 'wav');
});

test('probe: duration and streams from ffmpeg -i output', () => {
    const out = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':
  Duration: 00:08:01.53, start: 0.000000, bitrate: 1200 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 1080x1920
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s`;
    assert.deepEqual(parseProbeOutput(out), { durationSec: 481.53, hasAudio: true, hasVideo: true });
    assert.deepEqual(parseProbeOutput('  Duration: N/A\n  Stream #0:0: Video: png'), { durationSec: null, hasAudio: false, hasVideo: true });
    assert.equal(parseProbeOutput('Stream #0:1: Video: mjpeg (attached pic)').hasVideo, false, 'cover art is not video');
});

test('friendly errors in Vietnamese', () => {
    assert.equal(friendlyError(new Error('Stem separation cancelled.')), 'Đã huỷ.');
    assert.match(friendlyError(new Error('source has no decodable audio')), /không có âm thanh/);
    assert.match(friendlyError(new Error('spawn C:/x/ffmpeg.exe ENOENT')), /ffmpeg/);
});

test('ONNX session options (threads) reach InferenceSession.create, both engines', async () => {
    const created = [];
    const fakeOrt = {
        InferenceSession: { create: async (modelPath, options) => { created.push(options); return { inputNames: ['x'], outputNames: ['y'], run: async () => ({}) }; } },
        Tensor: function Tensor() {},
    };
    const sessionOptions = planThreads({ logical: 8 }).sessionOptions;
    await dnr.createDnrRunner('m.onnx', { preferGpu: false, ort: fakeOrt, inWorker: false, sessionOptions });
    await kim.createKimRunner('k.onnx', { preferGpu: true, ort: fakeOrt, inWorker: false, sessionOptions });
    assert.deepEqual(created[0], { ...sessionOptions, executionProviders: ['cpu'] });
    assert.equal(created[1].intraOpNumThreads, 4);
    assert.deepEqual(created[1].executionProviders, [process.platform === 'win32' ? 'dml' : 'cpu']);
});

// Fake Demucs: music = the mix, speech / sfx silent (exercises decode -> separate -> export).
const SEG = dnr.DNR_SEGMENT_SAMPLES;
const PLANE = 4 * 2048 * 374;
const fakeDnrRunner = async () => ({
    provider: 'fake',
    runCore: async (mix, mag) => {
        const spec = new Float32Array(3 * PLANE);
        spec.set(mag, 0);
        return { spec, time: new Float32Array(3 * 2 * SEG) };
    },
    release: async () => {},
});

const maxVolume = (file) => {
    const { stderr } = spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
    const m = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr);
    return m ? (m[1] === '-inf' ? -Infinity : Number(m[1])) : null;
};

test('job: video/audio in, chosen component out (WAV / FLAC / M4A), cache reused, nothing overwritten', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-job-'));
    const modelsDir = path.join(dir, 'models');
    fs.mkdirSync(modelsDir);
    fs.writeFileSync(path.join(modelsDir, 'demucs-dnr-v1.onnx'), 'fake model');
    try {
        // A short video with a tone, to check audio is pulled out of a video container.
        const input = path.join(dir, 'clip.mp4');
        execFileSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=12', '-f', 'lavfi', '-i', 'sine=f=330:d=12', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', input]);
        const commands = createCommandRunner();
        const base = { inputPath: input, ffmpegPath: FFMPEG, modelsDir, cacheDir: path.join(dir, 'cache'), runCommand: commands.run, checkpoint: commands.checkpoint, createRunner: fakeDnrRunner, threads: planThreads({ logical: 4 }) };
        const phases = [];
        const progress = [];
        const first = await runSeparationJob({ ...base, component: 'music', format: 'wav', onPhase: (p) => phases.push(p), onProgress: (d, t) => progress.push(`${d}/${t}`) });
        assert.deepEqual(phases, ['prepare', 'separate', 'export']);
        assert.deepEqual(progress, ['0/2', '1/2', '2/2']);
        assert.equal(first.cacheHit, false);
        assert.equal(path.basename(first.outputPath), 'clip - Nhạc nền.wav');
        const probe = await probeMedia(FFMPEG, first.outputPath);
        assert.ok(Math.abs(probe.durationSec - 12) < 0.1, `duration ${probe.durationSec}`);
        const musicPeak = maxVolume(first.outputPath);
        assert.ok(musicPeak > -30, `music stem carries the tone (${musicPeak} dB)`);

        const speech = await runSeparationJob({ ...base, component: 'speech', format: 'flac', outputDir: path.join(dir, 'out') });
        assert.equal(speech.cacheHit, true, 'switching component reuses the stems');
        assert.equal(path.basename(speech.outputPath), 'clip - Lời nói.flac');
        assert.ok(maxVolume(speech.outputPath) < -80, 'fake network leaves speech silent (24-bit floor)');

        const sfx = await runSeparationJob({ ...base, component: 'sfx', format: 'm4a' });
        assert.match(sfx.outputPath, /ASMR - SFX\.m4a$/);
        // Nhanh separates again (other overlap, its own cache entry), then is cached too.
        const fastProgress = [];
        const fast = await runSeparationJob({ ...base, component: 'speech', mode: 'fast', onProgress: (d, t) => fastProgress.push(`${d}/${t}`) });
        assert.equal(fast.cacheHit, false);
        assert.equal(fast.plan.overlap, 0.02);
        assert.deepEqual(fastProgress, ['0/2', '1/2', '2/2']);
        assert.equal((await runSeparationJob({ ...base, component: 'music', mode: 'fast' })).cacheHit, true);
        assert.equal((await runSeparationJob({ ...base, component: 'sfx', mode: 'standard' })).cacheHit, true, 'Chuẩn stems still there');
        const fastMusic = path.join(dir, 'clip - Nhạc nền (2).wav');
        assert.ok(maxVolume(fastMusic) > -30, 'fast music stem carries the tone');

        const again = await runSeparationJob({ ...base, component: 'music', format: 'wav' });
        assert.equal(path.basename(again.outputPath), 'clip - Nhạc nền (3).wav');

        const merged = await runSeparationJob({ ...base, components: ['music', 'sfx'], merge: true, format: 'wav' });
        assert.equal(merged.cacheHit, true);
        assert.equal(merged.plan.merge, true);
        assert.equal(path.basename(merged.outputPath), 'clip - Nhạc nền + ASMR - SFX.wav');
        assert.ok(maxVolume(merged.outputPath) > -30, 'merged music+sfx carries audio');

        assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [], 'no temp exports left');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('job: cancel stops it, missing model / no audio are reported', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-cancel-'));
    const modelsDir = path.join(dir, 'models');
    fs.mkdirSync(modelsDir);
    fs.writeFileSync(path.join(modelsDir, 'demucs-dnr-v1.onnx'), 'fake model');
    try {
        const input = path.join(dir, 'long.wav');
        execFileSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=200:d=40', input]);
        const commands = createCommandRunner();
        const base = { inputPath: input, ffmpegPath: FFMPEG, modelsDir, cacheDir: path.join(dir, 'cache'), runCommand: commands.run, checkpoint: commands.checkpoint, createRunner: fakeDnrRunner, threads: planThreads({ logical: 4 }) };
        await assert.rejects(runSeparationJob({ ...base, component: 'speech', onProgress: (d) => { if (d === 1) commands.cancel(); } }), (e) => friendlyError(e) === 'Đã huỷ.');
        assert.deepEqual(fs.readdirSync(path.join(dir, 'cache')).filter((n) => !n.startsWith('.')), [], 'temp files and lock cleaned up');
        assert.deepEqual(fs.readdirSync(dir).filter((n) => / - /.test(n)), [], 'no output written');

        await assert.rejects(runSeparationJob({ ...base, modelsDir: path.join(dir, 'none'), component: 'speech', runCommand: createCommandRunner().run, checkpoint: () => {} }), /Thiếu model demucs-dnr-v1\.onnx/);
        const silentVideo = path.join(dir, 'mute.mp4');
        execFileSync(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:d=1', '-c:v', 'libx264', silentVideo]);
        await assert.rejects(runSeparationJob({ ...base, inputPath: silentVideo, component: 'speech', runCommand: createCommandRunner().run, checkpoint: () => {} }), (e) => /không có âm thanh|ffmpeg/.test(friendlyError(e)));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
