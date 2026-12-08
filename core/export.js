// Turns a cached stem (FLAC 24-bit, 44.1 kHz stereo) into the file the user asked for.
const fs = require('fs');
const path = require('path');

const FORMATS = Object.freeze({
    wav: Object.freeze({ id: 'wav', label: 'WAV', ext: 'wav', codec: ['-c:a', 'pcm_s16le'] }),
    flac: Object.freeze({ id: 'flac', label: 'FLAC', ext: 'flac', codec: null }), // the cached stem as is
    m4a: Object.freeze({ id: 'm4a', label: 'M4A', ext: 'm4a', codec: ['-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart'] }),
});

function normalizeFormat(value) {
    return FORMATS[value] ? value : 'wav';
}

// Characters Windows does not allow in file names.
const cleanName = (name) => String(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'audio';

/** "<dir>/<input name> - <tag>.<ext>", then " (2)", " (3)"… so nothing is overwritten. */
function uniqueOutputPath(dir, inputPath, tag, ext, exists = fs.existsSync) {
    const base = `${cleanName(path.parse(inputPath).name)} - ${tag}`;
    for (let i = 1; ; i++) {
        const candidate = path.join(dir, `${base}${i === 1 ? '' : ` (${i})`}.${ext}`);
        if (!exists(candidate)) return candidate;
    }
}

/** @returns {string[] | null} ffmpeg args, or null when the stem is copied unchanged */
function buildExportArgs(stemPath, outPath, format) {
    const { codec } = FORMATS[normalizeFormat(format)];
    if (!codec) return null;
    return ['-y', '-v', 'error', '-i', stemPath, '-map_metadata', '-1', ...codec, outPath];
}

/** @returns {string[]} ffmpeg args to mix multiple stems into one file without attenuation */
function buildMergeArgs(stemPaths, outPath, format) {
    const fmt = normalizeFormat(format);
    const codec = FORMATS[fmt].codec || ['-c:a', 'flac'];
    const args = ['-y', '-v', 'error'];
    for (const stemPath of stemPaths) {
        args.push('-i', stemPath);
    }
    const inputs = stemPaths.map((_, idx) => `[${idx}:a]`).join('');
    args.push(
        '-filter_complex', `${inputs}amix=inputs=${stemPaths.length}:duration=longest:normalize=0[outa]`,
        '-map', '[outa]', '-map_metadata', '-1', ...codec,
        outPath,
    );
    return args;
}

async function writeAtomicExport({ inputPath, outputDir, tag, format, runWrite }) {
    const def = FORMATS[normalizeFormat(format)];
    fs.mkdirSync(outputDir, { recursive: true });
    const finalPath = uniqueOutputPath(outputDir, inputPath, tag, def.ext);
    const tempPath = path.join(outputDir, `.${path.basename(finalPath, `.${def.ext}`)}.tmp-${process.pid}-${Date.now()}.${def.ext}`);
    try {
        await runWrite(tempPath, def.id);
        fs.renameSync(tempPath, finalPath);
        return finalPath;
    } finally {
        try { fs.rmSync(tempPath, { force: true }); } catch (_) { }
    }
}

/**
 * Writes the export to a temp name next to the target and renames it when complete, so a
 * cancelled export never leaves a half-written file under the final name.
 * @returns {Promise<string>} final path
 */
async function exportStem({ stemPath, inputPath, outputDir, tag, format, ffmpegPath, runCommand }) {
    return writeAtomicExport({
        inputPath,
        outputDir,
        tag,
        format,
        runWrite: async (tempPath, fmtId) => {
            const args = buildExportArgs(stemPath, tempPath, fmtId);
            if (args) await runCommand(ffmpegPath, args);
            else fs.copyFileSync(stemPath, tempPath);
        },
    });
}

/**
 * Mixes multiple separated stems into a single output file atomically.
 * @returns {Promise<string>} final path
 */
async function exportMergedStems({ stemPaths, inputPath, outputDir, tag, format, ffmpegPath, runCommand }) {
    if (!Array.isArray(stemPaths) || stemPaths.length === 0) {
        throw new Error('Không có stem nào để gộp.');
    }
    if (stemPaths.length === 1) {
        return exportStem({ stemPath: stemPaths[0], inputPath, outputDir, tag, format, ffmpegPath, runCommand });
    }
    return writeAtomicExport({
        inputPath,
        outputDir,
        tag,
        format,
        runWrite: async (tempPath, fmtId) => {
            const args = buildMergeArgs(stemPaths, tempPath, fmtId);
            await runCommand(ffmpegPath, args);
        },
    });
}

module.exports = { FORMATS, normalizeFormat, uniqueOutputPath, buildExportArgs, buildMergeArgs, exportStem, exportMergedStems };
