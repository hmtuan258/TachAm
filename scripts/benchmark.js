// Times separation configs on one file (each run separates from scratch: --fresh).
//   node scripts/benchmark.js <file> [--set threads|modes]
// threads: CPU thread splits; modes: CPU / GPU x Chuẩn / Nhanh with the app's default threads.
const { execFileSync } = require('child_process');
const os = require('os');
const path = require('path');

const file = process.argv[2];
const set = process.argv.includes('--set') ? process.argv[process.argv.indexOf('--set') + 1] : 'modes';
if (!file) { console.error('node scripts/benchmark.js <file> [--set threads|modes]'); process.exit(2); }
const out = path.join(os.tmpdir(), 'tacham-bench-out');
const n = os.availableParallelism();

const configs = set === 'threads'
    ? [
        { name: `default`, args: [] },
        { name: 'dsp0 onnx16', args: ['--dsp', '0', '--onnx', String(n)] },
        { name: `dsp2 onnx${n - 2}`, args: ['--dsp', '2', '--onnx', String(n - 2)] },
        { name: `dsp4 onnx${n}`, args: ['--dsp', '4', '--onnx', String(n)] },
        { name: `dsp4 onnx${n / 2}`, args: ['--dsp', '4', '--onnx', String(n / 2)] },
        { name: `dsp6 onnx${n - 6}`, args: ['--dsp', '6', '--onnx', String(n - 6)] },
    ]
    : [
        { name: 'CPU Chuẩn (speech)', args: ['--component', 'speech'] },
        { name: 'CPU Nhanh (speech)', args: ['--component', 'speech', '--mode', 'fast'] },
        { name: 'GPU Chuẩn (speech)', args: ['--component', 'speech', '--gpu'] },
        { name: 'GPU Nhanh (speech)', args: ['--component', 'speech', '--mode', 'fast', '--gpu'] },
    ];

const rows = [];
for (const c of configs) {
    const json = execFileSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), file, '--fresh', '--json', '--out', out, ...c.args], { encoding: 'utf8', maxBuffer: 1 << 24 });
    const r = JSON.parse(json.trim().split('\n').pop());
    rows.push({ config: c.name, provider: r.provider, dsp: r.dspWorkers, onnx: r.onnxThreads, totalSec: r.seconds, separateSec: r.separateSeconds, audioSec: r.durationSec, rtf: r.realtimeFactor });
    console.log(JSON.stringify(rows[rows.length - 1]));
}
console.table(rows);
