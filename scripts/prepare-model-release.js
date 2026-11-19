// Builds the model file to upload to the GitHub Release and records its size / SHA-256 in
// core/model-store.js (the app checks the download against them).
//   node scripts/prepare-model-release.js            -> dist/release/demucs-dnr-v1.onnx.gz
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');

const root = path.join(__dirname, '..');
const storePath = path.join(root, 'core', 'model-store.js');

(async () => {
    const { MODEL } = require(storePath);
    const src = path.join(root, 'models', MODEL.fileName);
    if (!fs.existsSync(src)) {
        console.error(`Thiếu ${src} — chạy: npm run sync -- <ClipForge> --models`);
        process.exit(1);
    }
    const outDir = path.join(root, 'dist', 'release');
    fs.mkdirSync(outDir, { recursive: true });
    const gzPath = path.join(outDir, `${MODEL.fileName}.gz`);
    await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 9 }), fs.createWriteStream(gzPath));

    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(src), hash);
    const sha256 = hash.digest('hex');
    const size = fs.statSync(src).size;
    const downloadSize = fs.statSync(gzPath).size;

    let store = fs.readFileSync(storePath, 'utf8');
    store = store
        .replace(/size: \d+,/, `size: ${size},`)
        .replace(/sha256: '[0-9a-f]+',/, `sha256: '${sha256}',`)
        .replace(/downloadSize: \d+,/, `downloadSize: ${downloadSize},`);
    fs.writeFileSync(storePath, store);

    console.log([
        `File để upload: ${gzPath}`,
        `  ${downloadSize} byte (gzip), model ${size} byte, SHA-256 ${sha256}`,
        'Đã ghi size / sha256 / downloadSize vào core/model-store.js.',
        '',
        'Đưa lên GitHub:',
        `  1. Repo: https://github.com/<owner>/TachAm (công khai), owner khớp GITHUB_OWNER trong core/model-store.js`,
        '  2. Releases -> Draft a new release -> tag: model-v1',
        `  3. Kéo thả ${path.basename(gzPath)} vào phần Assets -> Publish release`,
        `  Link app sẽ tải: ${MODEL.urls[0]}`,
    ].join('\n'));
})();
