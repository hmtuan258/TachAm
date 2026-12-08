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
 * @param {{ component?: string, components?: string[], mode?: string, merge?: boolean }} params
 * @returns {{ component: string, components: string[], merge: boolean, mode: 'standard' | 'fast', engine: 'demucs', stem: string, stems: string[], tag: string, overlap: number | undefined }}
 *   overlap undefined = the engine default (cached under ClipForge's profile)
 */
function resolveJobPlan({ component, components, mode = 'standard', merge = false }) {
    const rawList = Array.isArray(components) && components.length > 0
        ? components
        : (component ? [component] : []);
    if (rawList.length === 0) throw new Error('Chưa chọn thành phần cần tách.');

    const list = [];
    for (const item of rawList) {
        if (!COMPONENTS[item]) throw new Error(`Thành phần không hợp lệ: ${item}`);
        if (!list.includes(item)) list.push(item);
    }

    const primary = list[0];
    const isMerge = Boolean(merge && list.length > 1);
    const fast = mode === 'fast';
    return {
        component: primary,
        components: list,
        merge: isMerge,
        mode: fast ? 'fast' : 'standard',
        engine: 'demucs',
        stem: primary,
        stems: list,
        tag: isMerge
            ? list.map((c) => COMPONENTS[c].fileTag).join(' + ')
            : COMPONENTS[primary].fileTag,
        overlap: fast ? FAST_OVERLAP : undefined,
    };
}

module.exports = { COMPONENTS, MODES, FAST_OVERLAP, resolveJobPlan };
