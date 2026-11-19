// The three components the app exports, and the two modes. Both modes run Demucs DnR (it gives
// speech / music / sfx); they differ only in how much consecutive segments overlap:
//   standard (Chuẩn): overlap 0.1 (ClipForge default) - segments cross-fade over ~0.87 s
//   fast (Nhanh):     overlap 0.02 - 8% fewer segments, 0.17 s cross-fade
// Measured on a 2-min clip (CPU, music stem): overlap 0.1 48.1 s, 0.02 44.6 s, 0 42.2 s. With 0 the
// segment edges (which the model separates worst) meet directly: sample jumps at the seams were
// 2.4x the local level on average, up to 6x (audible clicks every 8.7 s); with 0.02, 1.1x / 3.2x,
// close to Chuẩn. So Nhanh uses 0.02.
const COMPONENTS = Object.freeze({
    speech: Object.freeze({ id: 'speech', label: 'Lời nói', fileTag: 'Lời nói' }),
    music: Object.freeze({ id: 'music', label: 'Nhạc nền', fileTag: 'Nhạc nền' }),
    sfx: Object.freeze({ id: 'sfx', label: 'ASMR - SFX', fileTag: 'ASMR - SFX' }),
});
const MODES = Object.freeze(['standard', 'fast']);
const FAST_OVERLAP = 0.02;

/**
 * @param {{ component: string, mode?: string }} params
 * @returns {{ component: string, mode: 'standard' | 'fast', engine: 'demucs', stem: string, overlap: number | undefined }}
 *   overlap undefined = the engine default (cached under ClipForge's profile)
 */
function resolveJobPlan({ component, mode = 'standard' }) {
    if (!COMPONENTS[component]) throw new Error(`Thành phần không hợp lệ: ${component}`);
    const fast = mode === 'fast';
    return {
        component,
        mode: fast ? 'fast' : 'standard',
        engine: 'demucs',
        stem: component,
        overlap: fast ? FAST_OVERLAP : undefined,
    };
}

module.exports = { COMPONENTS, MODES, FAST_OVERLAP, resolveJobPlan };
