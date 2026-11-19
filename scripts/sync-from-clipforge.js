// Re-copies the stem-separation core from a ClipForge checkout and re-applies TachAm's patches.
//   node scripts/sync-from-clipforge.js <ClipForge folder> [--models] [--check]
// --models also copies models/*.onnx; --check only reports whether core/ is up to date.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const patches = require('./clipforge-patches');

const FILES = ['core-session.js', 'core-worker.js', 'demucs-dnr.js', 'dsp-pool.js', 'dsp-worker.js', 'fft.js', 'index.js', 'kim-mdx.js', 'options.js'];
// Kim_Vocal_2 (ClipForge "Nhanh") is not shipped: TachAm's Nhanh is Demucs without overlap.
const MODELS = ['demucs-dnr-v1.onnx'];
const ROOT = path.join(__dirname, '..');

const src = process.argv[2];
const check = process.argv.includes('--check');
if (!src || !fs.existsSync(path.join(src, 'utils', 'stem-separation', 'index.js'))) {
    console.error('Dùng: node scripts/sync-from-clipforge.js <thư mục ClipForge> [--models] [--check]');
    process.exit(2);
}
const lf = (s) => s.replace(/\r\n/g, '\n');

const built = {};
for (const file of FILES) built[file] = lf(fs.readFileSync(path.join(src, 'utils', 'stem-separation', file), 'utf8'));
built['../bg-music-cache.js'] = lf(fs.readFileSync(path.join(src, 'utils', 'bg-music-cache.js'), 'utf8'));
for (const [file, from, to] of patches) {
    if (!built[file].includes(from)) {
        console.error(`Patch không còn khớp với ${file}:\n  ${from.split('\n')[0]}\nHãy xem lại thay đổi bên ClipForge rồi sửa scripts/clipforge-patches.js.`);
        process.exit(1);
    }
    built[file] = built[file].replace(from, to);
}

let changed = 0;
for (const [file, content] of Object.entries(built)) {
    const target = path.join(ROOT, 'core', 'stem-separation', file);
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
    if (current === content) continue;
    changed += 1;
    console.log(`${check ? 'khác' : 'cập nhật'}: core/${path.relative(path.join(ROOT, 'core'), target).replace(/\\/g, '/')}`);
    if (!check) fs.writeFileSync(target, content);
}

let commit = 'unknown';
try { commit = execFileSync('git', ['-C', src, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch (_) { }
if (!check) {
    fs.writeFileSync(path.join(ROOT, 'core', 'stem-separation', 'VENDORED.txt'),
        `Copied from ClipForge utils/stem-separation (commit ${commit}) by scripts/sync-from-clipforge.js.\n` +
        'Do not edit these files directly: change scripts/clipforge-patches.js and re-run the sync.\n');
    if (process.argv.includes('--models')) {
        fs.mkdirSync(path.join(ROOT, 'models'), { recursive: true });
        for (const model of MODELS) {
            const from = path.join(src, 'models', model);
            if (fs.existsSync(from)) { fs.copyFileSync(from, path.join(ROOT, 'models', model)); console.log(`model: ${model}`); }
            else console.warn(`không thấy model ${from}`);
        }
    }
}
console.log(changed ? `${changed} file ${check ? 'khác bản ClipForge' : 'đã cập nhật'} (ClipForge ${commit}).` : `core/ đã khớp ClipForge ${commit}.`);
if (check && changed) process.exitCode = 1;
