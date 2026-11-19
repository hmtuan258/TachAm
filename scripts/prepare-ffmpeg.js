// Puts the ffmpeg that ships with the app into resources/ffmpeg/.
//   node scripts/prepare-ffmpeg.js [path\to\ffmpeg.exe]   (default: TACHAM_FFMPEG, then PATH)
// A static build (one ffmpeg.exe) is best; for a "shared" build its DLLs are copied too.
// Needs the native AAC encoder (M4A) and FLAC, which every standard build has.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

let from = process.argv[2] || process.env.TACHAM_FFMPEG;
if (!from) {
    try { from = execFileSync('where', ['ffmpeg'], { encoding: 'utf8' }).split(/\r?\n/).find(Boolean); } catch (_) { }
}
if (!from || !fs.existsSync(from)) {
    console.error('Không tìm thấy ffmpeg.exe. Dùng: node scripts/prepare-ffmpeg.js <đường dẫn ffmpeg.exe>');
    process.exit(1);
}
const dest = path.join(__dirname, '..', 'resources', 'ffmpeg');
fs.mkdirSync(dest, { recursive: true });
fs.readdirSync(dest).forEach((f) => fs.rmSync(path.join(dest, f), { force: true }));
fs.copyFileSync(from, path.join(dest, 'ffmpeg.exe'));
const dlls = fs.readdirSync(path.dirname(from)).filter((f) => /^(av|sw|postproc).*\.dll$/i.test(f));
dlls.forEach((f) => fs.copyFileSync(path.join(path.dirname(from), f), path.join(dest, f)));
const version = execFileSync(path.join(dest, 'ffmpeg.exe'), ['-hide_banner', '-version'], { encoding: 'utf8' }).split('\n')[0];
const encoders = execFileSync(path.join(dest, 'ffmpeg.exe'), ['-hide_banner', '-encoders'], { encoding: 'utf8' });
for (const enc of [' aac ', ' flac ', ' pcm_s16le ']) {
    if (!encoders.includes(enc)) { console.error(`ffmpeg này thiếu encoder${enc}`); process.exit(1); }
}
console.log(`${version}\n-> resources/ffmpeg/ffmpeg.exe${dlls.length ? ` (+${dlls.length} DLL)` : ''}`);
