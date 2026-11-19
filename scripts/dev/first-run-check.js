// First run of a packaged build: empty profile, model served by a local HTTP server (stands in
// for the GitHub Release), bare PATH. Checks: setup screen shows, cancel works, download
// completes, a separation runs, and a second launch goes straight to the main screen.
//   node scripts/dev/first-run-check.js <TachAm.exe> <model .onnx.gz> <media file> [shots dir]
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const [exe, gzPath, media, shotsArg] = process.argv.slice(2);
const shots = path.resolve(shotsArg || path.join(__dirname, '..', '..', 'dist', 'shots-first-run'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9335;

function serveModel() {
    const data = fs.readFileSync(gzPath);
    const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Length': data.length, 'Content-Type': 'application/octet-stream' });
        let i = 0;
        // ~25 MB/s so the progress bar is visible.
        const timer = setInterval(() => {
            if (res.destroyed) { clearInterval(timer); return; }
            if (i >= data.length) { clearInterval(timer); res.end(); return; }
            res.write(data.subarray(i, i + 512 * 1024));
            i += 512 * 1024;
        }, 20);
        req.on('close', () => clearInterval(timer));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function launch(userData, modelUrl) {
    const env = { ...process.env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`, TACHAM_USER_DATA: userData, TACHAM_MODEL_URL: modelUrl };
    const app = spawn(path.resolve(exe), [`--remote-debugging-port=${PORT}`], { stdio: 'ignore', env });
    let target;
    for (let i = 0; i < 80 && !target; i++) {
        await sleep(250);
        try { target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch (_) { }
    }
    if (!target) throw new Error('window not found');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let id = 0;
    const wait = new Map();
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } };
    const cdp = (method, params = {}) => new Promise((r) => { const n = ++id; wait.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
    const ev = async (expression) => {
        const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
        return r.result.result.value;
    };
    const shot = async (name) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(r.result.data, 'base64')); };
    await sleep(800);
    return { app, ev, shot, close: () => { ws.close(); app.kill(); } };
}

const visible = (id) => `!document.getElementById('${id}').classList.contains('hidden')`;

(async () => {
    fs.mkdirSync(shots, { recursive: true });
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-firstrun-'));
    const server = await serveModel();
    const url = `http://127.0.0.1:${server.address().port}/demucs-dnr-v1.onnx.gz`;
    const report = {};
    try {
        let ui = await launch(userData, url);
        report.setupShown = await ui.ev(visible('setup'));
        report.mainHidden = await ui.ev(`getComputedStyle(document.getElementById('drop')).display === 'none'`);
        await ui.shot('1-setup');

        // Cancel part-way.
        await ui.ev(`document.getElementById('modelDownload').click()`);
        for (let i = 0; i < 100; i++) { await sleep(100); if ((await ui.ev(`document.getElementById('setupFill').style.width`)) > '2') break; }
        await ui.shot('2-downloading');
        await ui.ev(`document.getElementById('modelCancel').click()`);
        for (let i = 0; i < 50; i++) { await sleep(100); if (await ui.ev(visible('setupError'))) break; }
        report.cancelMessage = await ui.ev(`document.getElementById('setupError').textContent`);
        report.noPartAfterCancel = !fs.existsSync(path.join(userData, 'models')) || fs.readdirSync(path.join(userData, 'models')).length === 0;

        // Download for real.
        const t0 = Date.now();
        await ui.ev(`document.getElementById('modelDownload').click()`);
        for (let i = 0; i < 600; i++) { await sleep(200); if (!(await ui.ev(visible('setup')))) break; if (await ui.ev(visible('setupError')) && !(await ui.ev(visible('modelCancel')))) break; }
        report.downloadSeconds = (Date.now() - t0) / 1000;
        report.setupError = await ui.ev(`document.getElementById('setupError').textContent`);
        report.mainShownAfterDownload = !(await ui.ev(visible('setup')));
        report.modelFiles = fs.readdirSync(path.join(userData, 'models'));
        await ui.shot('3-ready');

        // Separate something.
        await ui.ev(`useFile(${JSON.stringify(path.resolve(media))})`);
        await ui.ev(`document.getElementById('start').click()`);
        for (let i = 0; i < 600; i++) { await sleep(500); if (!(await ui.ev('state.running'))) break; }
        report.result = await ui.ev(`document.getElementById('resultTitle').textContent + ' | ' + document.getElementById('resultMeta').textContent + ' | ' + document.getElementById('error').textContent`);
        await ui.shot('4-separated');
        ui.close();
        await sleep(1500);

        // Second launch: straight to the main screen.
        ui = await launch(userData, 'http://127.0.0.1:1/unused');
        report.secondLaunchSetupShown = await ui.ev(visible('setup'));
        ui.close();
    } finally {
        server.close();
        await sleep(1000);
        fs.rmSync(userData, { recursive: true, force: true });
    }
    console.log(JSON.stringify(report, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
