// Fails the build early when ffmpeg (packed into the app) is missing. The model is not packed:
// the app downloads it on first run (see core/model-store.js, npm run release:model).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
if (!fs.existsSync(path.join(root, 'resources/ffmpeg/ffmpeg.exe'))) {
    console.error('Thiếu resources/ffmpeg/ffmpeg.exe — chạy: npm run prepare:ffmpeg -- <ffmpeg.exe>');
    process.exit(1);
}
const { MODEL } = require('../core/model-store');
console.log(`Tài nguyên đóng gói đầy đủ (model tải lần đầu từ ${MODEL.urls[0]}).`);
