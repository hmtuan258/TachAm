// Reads duration / audio presence from `ffmpeg -i` (no ffprobe needed).
const { spawn } = require('child_process');

/** @returns {{ durationSec: number | null, hasAudio: boolean, hasVideo: boolean }} */
function parseProbeOutput(stderr) {
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
    const durationSec = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
    return {
        durationSec,
        hasAudio: /Stream #\d+:\d+.*?: Audio:/.test(stderr),
        hasVideo: /Stream #\d+:\d+.*?: Video:(?!.*attached pic)/.test(stderr),
    };
}

function probeMedia(ffmpegPath, filePath) {
    return new Promise((resolve, reject) => {
        const child = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('close', () => resolve(parseProbeOutput(stderr))); // exits 1 without an output file
    });
}

module.exports = { parseProbeOutput, probeMedia };
