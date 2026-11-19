// Fails the build early when the models or ffmpeg that get packed into the app are missing.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const required = [
    ['models/demucs-dnr-v1.onnx', 'npm run sync -- <ClipForge> --models'],
    ['resources/ffmpeg/ffmpeg.exe', 'npm run prepare:ffmpeg -- <ffmpeg.exe>'],
];
const optional = [];
let ok = true;
for (const [file, fix] of required) {
    if (!fs.existsSync(path.join(root, file))) { console.error(`Thiếu ${file} — chạy: ${fix}`); ok = false; }
}
for (const [file, note] of optional) {
    if (!fs.existsSync(path.join(root, file))) console.warn(`Không có ${file} (${note}).`);
}
if (!ok) process.exit(1);
console.log('Tài nguyên đóng gói đầy đủ.');
