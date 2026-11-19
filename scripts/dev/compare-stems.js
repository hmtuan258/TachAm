// Compares a Nhanh (overlap 0) stem with the Chuẩn one for the same input.
//   node scripts/dev/compare-stems.js <chuan.wav> <nhanh.wav>
// Prints the overall SNR of Nhanh against Chuẩn, the SNR near Nhanh's segment seams vs. in the
// middle of segments, and how big the sample-to-sample jump is right at each seam compared with
// the jumps around it (≈1 = no click).
const { execFileSync } = require('child_process');
const path = require('path');
const { DNR_SEGMENT_SAMPLES: SEG } = require('../../core/stem-separation/demucs-dnr');

const FFMPEG = process.env.TACHAM_FFMPEG || path.join(__dirname, '..', '..', 'resources', 'ffmpeg', 'ffmpeg.exe');
const decode = (file) => {
    const buf = execFileSync(FFMPEG, ['-v', 'error', '-i', file, '-ac', '1', '-ar', '44100', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
    return new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
};
const [a, b] = process.argv.slice(2).map(decode);
const n = Math.min(a.length, b.length);
const snr = (from, to) => {
    let p = 0, e = 0;
    for (let i = Math.max(0, from); i < Math.min(n, to); i++) { p += a[i] * a[i]; e += (a[i] - b[i]) ** 2; }
    return e > 0 ? 10 * Math.log10(p / e) : Infinity;
};
const W = Math.round(0.1 * 44100); // ±100 ms
const seams = [];
// Seams of the second file: segment starts at its overlap (TACHAM_OVERLAP, default 0).
const stride = Math.floor((1 - Number(process.env.TACHAM_OVERLAP || 0)) * SEG);
for (let s = stride; s < n - W; s += stride) seams.push(s);
const avg = (xs) => xs.filter(Number.isFinite).reduce((x, y) => x + y, 0) / xs.filter(Number.isFinite).length;
const jump = (x, s) => {
    const d = Math.abs(x[s] - x[s - 1]);
    const around = [];
    for (let i = s - 2000; i < s + 2000; i++) if (i !== s) around.push(Math.abs(x[i] - x[i - 1]));
    around.sort((p, q) => p - q);
    const med = around[Math.floor(around.length / 2)] || 1e-9;
    return d / med;
};
console.log(JSON.stringify({
    seconds: +(n / 44100).toFixed(1),
    seams: seams.length,
    snrOverallDb: +snr(0, n).toFixed(1),
    snrNearSeamsDb: +avg(seams.map((s) => snr(s - W, s + W))).toFixed(1),
    snrMidSegmentDb: +avg(seams.map((s) => snr(s - Math.floor(SEG / 2) - W, s - Math.floor(SEG / 2) + W))).toFixed(1),
    seamJumpChuan: +avg(seams.map((s) => jump(a, s))).toFixed(2),
    seamJumpNhanh: +avg(seams.map((s) => jump(b, s))).toFixed(2),
    seamJumpNhanhMax: +Math.max(...seams.map((s) => jump(b, s))).toFixed(2),
}, null, 2));
