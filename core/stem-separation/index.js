// Stem separation for Studio renders: split the source audio into speech / sfx (ASMR, tool and
// cooking sounds) / music once, cache the stems as FLAC, and rebuild the soundtrack from the
// stems the user keeps (e.g. speech + sfx without the original music).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pruneBgMusicCache } = require('../bg-music-cache');
const { DNR_SAMPLE_RATE, DNR_SOURCES, separateRawStereoFile, createDnrRunner } = require('./demucs-dnr');
const { KIM_SOURCES, separateKimRawStereoFile, createKimRunner } = require('./kim-mdx');
const {
    DEFAULT_STEM_VOLUMES, STEM_PRESETS, normalizeStemSeparationOptions, normalizeStemSeparationConfig,
    resolveStemPreset, estimateRemainingSeconds, normalizeStemEngine,
} = require('./options');

// Bump when the model, its export or the stem encoding changes so old stems are not reused.
const STEM_PROFILE = 'demucs-dnr-onnx-v1|overlap0.1|flac24|content-key';
const STEM_MODEL_FILENAME = 'demucs-dnr-v1.onnx';
const STEM_CACHE_DIRNAME = 'TachAmStemCache';
const STEM_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STEM_CACHE_MAX_BYTES = 5 * 1024 * 1024 * 1024;

// Separation engines (modes). Each one has its own model, stems and cache profile, so switching
// mode never reuses or overwrites the other mode's stems. 'gpu' (PyTorch CUDA) is not available yet.
const STEM_ENGINE_DEFS = Object.freeze({
    demucs: Object.freeze({
        id: 'demucs',
        label: 'Chuẩn (Demucs DnR)',
        sources: DNR_SOURCES,
        modelFileName: STEM_MODEL_FILENAME,
        profile: STEM_PROFILE,
        createRunner: createDnrRunner,
        separate: ({ runner, ...rest }) => separateRawStereoFile({ ...rest, runCore: runner.runCore }),
    }),
    kim: Object.freeze({
        id: 'kim',
        label: 'Nhanh (Kim_Vocal_2)',
        sources: KIM_SOURCES,
        modelFileName: 'Kim_Vocal_2.onnx',
        profile: 'kim-vocal-2-mdx|flac24|content-key',
        createRunner: createKimRunner,
        separate: ({ runner, ...rest }) => separateKimRawStereoFile({ ...rest, runCore: runner.runCore }),
    }),
});

/** @returns {typeof STEM_ENGINE_DEFS.demucs | null} null for engines that are not available (gpu) */
function getStemEngine(id) {
    return STEM_ENGINE_DEFS[normalizeStemEngine(id)] || null;
}

/**
 * Model lookup order: explicit path, CLIPFORGE_STEM_MODEL, then the usual install locations.
 * @returns {string | null}
 */
function resolveStemModelPath({ fileName = STEM_MODEL_FILENAME, explicitPath = null, appRoot = null, resourcesPath = null, userDataPath = null, env = process.env, exists = fs.existsSync } = {}) {
    const candidates = [
        explicitPath,
        fileName === STEM_MODEL_FILENAME && env && env.CLIPFORGE_STEM_MODEL,
        userDataPath && path.join(userDataPath, 'models', fileName),
        resourcesPath && path.join(resourcesPath, 'models', fileName),
        appRoot && path.join(appRoot, 'models', fileName),
    ].filter(Boolean);
    return candidates.find((candidate) => exists(candidate)) || null;
}

function resolveStemCacheDir(baseTempDir) {
    return path.join(baseTempDir, STEM_CACHE_DIRNAME);
}

/** Cache key: source file identity (path, size, mtime), the model file size and the profile. */
const FINGERPRINT_SAMPLE_BYTES = 1024 * 1024;

/**
 * Content fingerprint of the source: its size plus 1 MB samples from 25 / 50 / 75 % into the file
 * (inside the media data, away from container headers). A re-download of the same video, or a
 * copy under another name, maps to the same stems; editing the file does not.
 */
function fingerprintFile(filePath, { statFn = fs.statSync, readSample = null } = {}) {
    const { size } = statFn(filePath);
    const hash = crypto.createHash('sha1').update(String(size));
    const read = readSample || ((offset, length) => {
        const fd = fs.openSync(filePath, 'r');
        try {
            const buf = Buffer.alloc(length);
            const n = fs.readSync(fd, buf, 0, length, offset);
            return buf.subarray(0, n);
        } finally {
            fs.closeSync(fd);
        }
    });
    for (const fraction of [0.25, 0.5, 0.75]) {
        const length = Math.min(FINGERPRINT_SAMPLE_BYTES, size);
        const offset = Math.max(0, Math.min(size - length, Math.floor(size * fraction)));
        hash.update(read(offset, length));
    }
    return hash.digest('hex');
}

function buildStemCacheKey(inputPath, modelPath, { statFn = fs.statSync, readSample = null, profile = STEM_PROFILE } = {}) {
    const model = statFn(modelPath);
    return crypto
        .createHash('sha1')
        .update(JSON.stringify({
            profile,
            input: fingerprintFile(inputPath, { statFn, readSample }),
            model: { size: model.size },
        }))
        .digest('hex');
}

function getStemCachePaths(cacheDir, key, sources = DNR_SOURCES) {
    return Object.fromEntries(sources.map((source) => [source, path.join(cacheDir, `${key}_${source}.flac`)]));
}

const safeTag = (value) => String(value || 'task').replace(/[^A-Za-z0-9_-]/g, '_');

/** @returns {Record<string, string> | null} cached stem paths, or null when any stem is missing */
function findCachedStems({ inputPath, modelPath, cacheDir, engine = 'demucs' }) {
    const def = getStemEngine(engine);
    if (!def) return null;
    try {
        const paths = getStemCachePaths(cacheDir, buildStemCacheKey(inputPath, modelPath, { profile: def.profile }), def.sources);
        return def.sources.every((source) => fs.existsSync(paths[source]) && fs.statSync(paths[source]).size > 0) ? paths : null;
    } catch (_) {
        return null;
    }
}

const STEM_LOCK_STALE_MS = 2 * 60 * 1000; // a holder that stops updating its lock for this long is gone
const STEM_LOCK_POLL_MS = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Takes the per-video separation lock, or waits for the current holder (reporting its progress)
 * until the stems are cached. The holder rewrites the lock on every segment, so a crashed holder
 * goes stale and is taken over.
 * @returns {Promise<{ update: (done: number, total: number) => void, release: () => void } | null>}
 *   the lock, or null when another job finished the stems while we waited
 */
async function acquireStemLock({ cacheDir, key, isCached, onProgress, checkpoint, log = () => {}, staleMs = STEM_LOCK_STALE_MS, pollMs = STEM_LOCK_POLL_MS }) {
    const lockPath = path.join(cacheDir, `${key}.tmp-lock`);
    const write = (fd, state) => {
        const body = Buffer.from(JSON.stringify(state));
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, body, 0, body.length, 0);
    };
    let announcedWait = false;
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            const state = { pid: process.pid, done: 0, total: 0 };
            write(fd, state);
            let released = false;
            return {
                update(done, total) {
                    if (released) return;
                    try {
                        write(fd, { ...state, done, total });
                        const now = new Date();
                        fs.futimesSync(fd, now, now);
                    } catch (_) { }
                },
                release() {
                    if (released) return;
                    released = true;
                    try { fs.closeSync(fd); } catch (_) { }
                    try { fs.rmSync(lockPath, { force: true }); } catch (_) { }
                },
            };
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
        // Someone else is separating this video.
        let stat = null;
        try { stat = fs.statSync(lockPath); } catch (_) { continue; } // released meanwhile: retry
        if (Date.now() - stat.mtimeMs > staleMs) {
            log('Stem separation: previous job stopped responding, taking over.');
            try { fs.rmSync(lockPath, { force: true }); } catch (_) { }
            continue;
        }
        if (!announcedWait) {
            announcedWait = true;
            log('Stem separation: this video is already being separated, waiting for it.');
        }
        try {
            const { done, total } = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (onProgress && total > 0) onProgress(done, total);
        } catch (_) { }
        if (checkpoint) await checkpoint();
        await sleep(pollMs);
        if (isCached()) return null;
    }
}

/**
 * Returns cached stems for `inputPath`, separating them first when needed.
 * @param {object} params
 * @param {string} params.inputPath source video / audio
 * @param {string} params.ffmpegPath
 * @param {string} params.modelPath ONNX core (see resolveStemModelPath)
 * @param {string} params.cacheDir
 * @param {string} [params.taskId]
 * @param {(cmd: string, args: string[]) => Promise<any>} params.runCommand cancelable process runner
 * @param {(msg: string) => void} [params.log]
 * @param {(done: number, total: number) => void} [params.onProgress]
 * @param {() => (void | Promise<void>)} [params.checkpoint] throws to cancel
 * @param {boolean} [params.preferGpu]
 * @param {'demucs' | 'kim'} [params.engine]
 * @param {Function} [params.createRunner] injectable for tests
 * @param {number} [params.workers] DSP worker threads (default: dsp-pool's defaultPoolSize)
 * @param {object} [params.sessionOptions] ONNX Runtime session options (intraOpNumThreads, ...)
 * @param {number} [params.overlap] Demucs segment overlap (default 0.1); stems cached per overlap
 * @returns {Promise<{ paths: Record<string, string>, cacheHit: boolean, key: string, provider?: string, seconds?: number }>}
 */
async function ensureSeparatedStems({
    inputPath, ffmpegPath, modelPath, cacheDir, taskId, runCommand,
    log = () => {}, onProgress, checkpoint, preferGpu = true, engine = 'demucs', createRunner = null,
    workers, sessionOptions = {}, overlap, gpuLoad = 'max',
}) {
    const def = getStemEngine(engine);
    if (!def) throw new Error(`Stem separation mode "${engine}" is not available yet.`);
    const sources = def.sources;
    fs.mkdirSync(cacheDir, { recursive: true });
    const profile = overlap === undefined ? def.profile : `${def.profile}|overlap=${overlap}`;
    const key = buildStemCacheKey(inputPath, modelPath, { profile });
    const paths = getStemCachePaths(cacheDir, key, sources);
    const isCached = () => sources.every((source) => fs.existsSync(paths[source]) && fs.statSync(paths[source]).size > 0);
    const cacheHit = (waited) => {
        const now = new Date();
        sources.forEach((source) => { try { fs.utimesSync(paths[source], now, now); } catch (_) { } });
        return { paths, cacheHit: true, key, waited };
    };
    if (isCached()) return cacheHit(false);

    // One separation per video at a time: the Studio panel's background job and a render reading
    // the same source share it instead of both running on the GPU.
    const lock = await acquireStemLock({ cacheDir, key, isCached, onProgress, checkpoint, log });
    if (!lock) return cacheHit(true);
    if (isCached()) {
        lock.release();
        return cacheHit(true);
    }
    const reportProgress = (done, total) => {
        lock.update(done, total);
        if (onProgress) onProgress(done, total);
    };

    const tag = `${key}.tmp-${safeTag(taskId)}`;
    const mixRaw = path.join(cacheDir, `${tag}_mix.f32`);
    const stemRaw = Object.fromEntries(sources.map((source) => [source, path.join(cacheDir, `${tag}_${source}.f32`)]));
    const stemTmp = Object.fromEntries(sources.map((source) => [source, path.join(cacheDir, `${tag}_${source}.flac`)]));
    const startedAt = Date.now();
    let runner = null;
    try {
        await runCommand(ffmpegPath, ['-y', '-v', 'error', '-i', inputPath, '-vn', '-ac', '2', '-ar', String(DNR_SAMPLE_RATE), '-f', 'f32le', '-acodec', 'pcm_f32le', mixRaw]);
        if (!fs.existsSync(mixRaw) || fs.statSync(mixRaw).size === 0) throw new Error('source has no decodable audio');
        runner = await (createRunner || def.createRunner)(modelPath, { preferGpu, log, sessionOptions });
        await def.separate({ inputRawPath: mixRaw, outputRawPaths: stemRaw, runner, onProgress: reportProgress, checkpoint, workers, gpuLoad, ...(overlap === undefined ? {} : { overlap }) });
        // Encode the stems in parallel (one ffmpeg each).
        await Promise.all(sources.map((source) => runCommand(ffmpegPath, ['-y', '-v', 'error', '-f', 'f32le', '-ar', String(DNR_SAMPLE_RATE), '-ac', '2', '-i', stemRaw[source], '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', stemTmp[source]])));
        for (const source of sources) {
            try {
                fs.renameSync(stemTmp[source], paths[source]);
            } catch (renameError) {
                // A parallel render may have just produced the same entry.
                if (!fs.existsSync(paths[source])) throw renameError;
            }
        }
        pruneBgMusicCache(cacheDir, { maxAgeMs: STEM_CACHE_MAX_AGE_MS, maxBytes: STEM_CACHE_MAX_BYTES, keepPath: paths.speech });
        return { paths, cacheHit: false, key, provider: runner.provider, seconds: (Date.now() - startedAt) / 1000 };
    } finally {
        lock.release();
        if (runner && runner.release) { try { await runner.release(); } catch (_) { } }
        [mixRaw, ...Object.values(stemRaw), ...Object.values(stemTmp)].forEach((file) => { try { fs.rmSync(file, { force: true }); } catch (_) { } });
    }
}

/**
 * Filtergraph that rebuilds the soundtrack from the kept stems.
 * @param {Record<string, number | null>} inputIndexes ffmpeg input index per stem (null = not added);
 *   its keys are the engine's stems (speech / sfx / music, or speech / rest)
 * @param {Record<string, number>} volumes percent
 * @param {string} outputLabel
 * @returns {{ filters: string[], label: string } | null} null when every stem is muted
 */
function buildStemMixFilters(inputIndexes, volumes, outputLabel = 'a_stem_mix') {
    const kept = Object.keys(inputIndexes).filter((source) => inputIndexes[source] !== null && inputIndexes[source] !== undefined && volumes[source] > 0);
    if (kept.length === 0) return null;
    const filters = kept.map((source) => `[${inputIndexes[source]}:a]volume=${((volumes[source] || 0) / 100).toFixed(3)}[a_stem_${source}]`);
    if (kept.length === 1) {
        filters.push(`[a_stem_${kept[0]}]anull[${outputLabel}]`);
    } else {
        // normalize=0: plain sum, so all stems at 100% reproduce the original level.
        filters.push(`${kept.map((source) => `[a_stem_${source}]`).join('')}amix=inputs=${kept.length}:duration=longest:normalize=0[${outputLabel}]`);
    }
    return { filters, label: outputLabel };
}

// Every cache file starts with its video's cache key: `${key}_${source}.flac`, `${key}.tmp-…`.
const cacheKeyOfFile = (name) => (name.match(/^[0-9a-f]{16,}/i) || [null])[0];

function listStemCacheFiles(cacheDir) {
    try {
        return fs.readdirSync(cacheDir).map((name) => {
            try {
                const stat = fs.statSync(path.join(cacheDir, name));
                return stat.isFile() ? { name, size: stat.size, mtimeMs: stat.mtimeMs } : null;
            } catch (_) { return null; }
        }).filter(Boolean);
    } catch (_) {
        return [];
    }
}

// Keys whose separation is running right now (lock refreshed within the stale window).
function activeStemKeys(files, now = Date.now(), staleMs = STEM_LOCK_STALE_MS) {
    return new Set(files
        .filter((file) => file.name.endsWith('.tmp-lock') && now - file.mtimeMs <= staleMs)
        .map((file) => cacheKeyOfFile(file.name))
        .filter(Boolean));
}

/**
 * Size of the stem cache, for Settings.
 * @returns {{ dir: string, bytes: number, files: number, videos: number, busy: number }}
 */
function getStemCacheInfo(cacheDir) {
    const files = listStemCacheFiles(cacheDir);
    const stems = files.filter((file) => /_[a-z]+\.flac$/i.test(file.name) && !file.name.includes('.tmp-'));
    return {
        dir: cacheDir,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
        files: files.length,
        videos: new Set(stems.map((file) => cacheKeyOfFile(file.name)).filter(Boolean)).size,
        busy: activeStemKeys(files).size,
    };
}

/**
 * Deletes cached stems, keeping the files of separations that are running right now.
 * @returns {{ removedFiles: number, freedBytes: number, skippedBusy: number }}
 */
function clearStemCache(cacheDir, { now = Date.now() } = {}) {
    const files = listStemCacheFiles(cacheDir);
    const busy = activeStemKeys(files, now);
    let removedFiles = 0;
    let freedBytes = 0;
    for (const file of files) {
        const key = cacheKeyOfFile(file.name);
        if (key && busy.has(key)) continue;
        try {
            fs.rmSync(path.join(cacheDir, file.name), { force: true });
            removedFiles += 1;
            freedBytes += file.size;
        } catch (_) { }
    }
    return { removedFiles, freedBytes, skippedBusy: busy.size };
}

module.exports = {
    STEM_PROFILE,
    STEM_MODEL_FILENAME,
    STEM_CACHE_MAX_AGE_MS,
    STEM_CACHE_MAX_BYTES,
    DEFAULT_STEM_VOLUMES,
    STEM_PRESETS,
    STEM_ENGINE_DEFS,
    getStemEngine,
    DNR_SOURCES,
    KIM_SOURCES,
    normalizeStemSeparationConfig,
    resolveStemPreset,
    estimateRemainingSeconds,
    normalizeStemSeparationOptions,
    resolveStemModelPath,
    resolveStemCacheDir,
    buildStemCacheKey,
    fingerprintFile,
    acquireStemLock,
    getStemCachePaths,
    findCachedStems,
    ensureSeparatedStems,
    buildStemMixFilters,
    getStemCacheInfo,
    clearStemCache,
};
