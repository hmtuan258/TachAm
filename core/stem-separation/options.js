// Stem separation settings shared by the Studio UI (renderer) and the render worker.
// No Node-only imports here: the renderer bundles this file.

// Separation engines ("modes"):
//   demucs - Chuẩn: Demucs DnR, speech / sfx / music
//   kim    - Nhanh: UVR Kim_Vocal_2 (MDX-Net), speech / rest (music + sfx together)
//   gpu    - GPU (PyTorch CUDA): not available yet; same stems as demucs
const STEM_ENGINES = Object.freeze(['demucs', 'kim', 'gpu']);
const DEFAULT_STEM_ENGINE = 'demucs';
const AVAILABLE_STEM_ENGINES = Object.freeze(['demucs', 'kim']);

const ENGINE_SOURCES = Object.freeze({
    demucs: Object.freeze(['speech', 'sfx', 'music']),
    kim: Object.freeze(['speech', 'rest']),
    gpu: Object.freeze(['speech', 'sfx', 'music']),
});

// Rough processing cost per second of audio on a GTX 1660 Ti class GPU (DirectML) with the
// parallel pipeline, for the estimate shown before a run. Measured on an 8-min video: Demucs
// 20 s (0.042 s/s), Kim 19 s (0.039 s/s); rounded up a little for a GPU shared with other apps.
const ENGINE_SECONDS_PER_AUDIO_SECOND = Object.freeze({ demucs: 0.05, kim: 0.045, gpu: null });

const STEM_SOURCES = ENGINE_SOURCES.demucs;
const ALL_STEM_VOLUME_KEYS = Object.freeze(['speech', 'sfx', 'music', 'rest']);
const STEM_VOLUME_MAX = 200;
const DEFAULT_STEM_VOLUMES = Object.freeze({ speech: 100, sfx: 100, music: 0, rest: 0 });

// One-click mixes per engine; anything else shows as "custom".
const STEM_PRESETS = Object.freeze({
    no_music: Object.freeze({ speech: 100, sfx: 100, music: 0 }),
    speech_only: Object.freeze({ speech: 100, sfx: 0, music: 0 }),
    music_only: Object.freeze({ speech: 0, sfx: 0, music: 100 }),
});
const KIM_PRESETS = Object.freeze({
    speech_only: Object.freeze({ speech: 100, rest: 0 }),
    no_speech: Object.freeze({ speech: 0, rest: 100 }),
});
const ENGINE_PRESETS = Object.freeze({ demucs: STEM_PRESETS, kim: KIM_PRESETS, gpu: STEM_PRESETS });

function clampVolume(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(STEM_VOLUME_MAX, Math.max(0, Math.round(n)));
}

/** @returns {'demucs' | 'kim' | 'gpu'} */
function normalizeStemEngine(value) {
    return /** @type {any} */ (STEM_ENGINES.includes(value) ? value : DEFAULT_STEM_ENGINE);
}

/**
 * @param {any} raw `{ enabled, engine, speech, sfx, music, rest }` volumes in percent
 * @returns {{ enabled: boolean, engine: 'demucs' | 'kim' | 'gpu', volumes: { speech: number, sfx: number, music: number, rest: number } }}
 */
function normalizeStemSeparationOptions(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: source.enabled === true,
        engine: normalizeStemEngine(source.engine),
        volumes: {
            speech: clampVolume(source.speech, DEFAULT_STEM_VOLUMES.speech),
            sfx: clampVolume(source.sfx, DEFAULT_STEM_VOLUMES.sfx),
            music: clampVolume(source.music, DEFAULT_STEM_VOLUMES.music),
            rest: clampVolume(source.rest, DEFAULT_STEM_VOLUMES.rest),
        },
    };
}

/**
 * Flat config as stored in Studio state / queue drafts.
 * @returns {{ enabled: boolean, engine: 'demucs' | 'kim' | 'gpu', speech: number, sfx: number, music: number, rest: number }}
 */
function normalizeStemSeparationConfig(raw) {
    const { enabled, engine, volumes } = normalizeStemSeparationOptions(raw);
    return { enabled, engine, ...volumes };
}

/** @returns {string} preset id for the config's engine, or 'custom' */
function resolveStemPreset(raw) {
    const { engine, volumes } = normalizeStemSeparationOptions(raw);
    const sources = ENGINE_SOURCES[engine];
    const match = Object.entries(ENGINE_PRESETS[engine]).find(([, preset]) => sources.every((source) => preset[source] === volumes[source]));
    return match ? match[0] : 'custom';
}

/** Expected processing time for `durationSec` of audio, or null when unknown. */
function estimateSeparationSeconds(engine, durationSec) {
    const rate = ENGINE_SECONDS_PER_AUDIO_SECOND[normalizeStemEngine(engine)];
    return rate && Number(durationSec) > 0 ? Math.round(rate * Number(durationSec)) : null;
}

/**
 * Remaining time from the pace since `startDone` segments were done at `startedAt`.
 * @returns {number | null} seconds, or null until at least one segment was timed
 */
function estimateRemainingSeconds({ startedAt, startDone = 0, done, total, now = Date.now() }) {
    const finished = done - startDone;
    if (!(finished > 0) || !(total > done) || !(now > startedAt)) return done >= total && total > 0 ? 0 : null;
    return Math.round(((now - startedAt) / finished) * (total - done) / 1000);
}

/** "khoảng 1 phút 20 giây" / "dưới 10 giây" */
function formatRemainingVi(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '';
    if (seconds < 10) return 'dưới 10 giây';
    const rounded = seconds < 60 ? Math.round(seconds / 5) * 5 : Math.round(seconds / 10) * 10;
    const minutes = Math.floor(rounded / 60);
    const secs = rounded % 60;
    if (minutes === 0) return `khoảng ${secs} giây`;
    return secs === 0 ? `khoảng ${minutes} phút` : `khoảng ${minutes} phút ${secs} giây`;
}

module.exports = {
    STEM_ENGINES,
    DEFAULT_STEM_ENGINE,
    AVAILABLE_STEM_ENGINES,
    ENGINE_SOURCES,
    ENGINE_PRESETS,
    STEM_SOURCES,
    ALL_STEM_VOLUME_KEYS,
    STEM_VOLUME_MAX,
    DEFAULT_STEM_VOLUMES,
    STEM_PRESETS,
    KIM_PRESETS,
    normalizeStemEngine,
    normalizeStemSeparationOptions,
    normalizeStemSeparationConfig,
    resolveStemPreset,
    estimateSeparationSeconds,
    estimateRemainingSeconds,
    formatRemainingVi,
};
