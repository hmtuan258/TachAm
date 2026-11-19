// End-to-end smoke test of the real Electron app: launches it with a DevTools port, loads a
// file through the page's own API, runs one job and saves screenshots.
//   node scripts/e2e-smoke.js <media file> [--component speech] [--shots <dir>] [--cancel]
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const file = path.resolve(args[0] || '');
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const component = opt('component', 'speech');
const shots = path.resolve(opt('shots', path.join(__dirname, '..', 'dist', 'shots')));
const cancel = args.includes('--cancel');
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
    if (!fs.existsSync(file)) throw new Error(`no file ${file}`);
    fs.mkdirSync(shots, { recursive: true });
    // --exe <TachAm.exe> tests a packaged build with a bare PATH (no Node / ffmpeg / Python).
    const exe = opt('exe', null);
    const env = exe ? { ...process.env, PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` } : process.env;
    const app = exe
        ? spawn(path.resolve(exe), [`--remote-debugging-port=${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'], env })
        : spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
    let appLog = '';
    app.stdout.on('data', (d) => { appLog += d; });
    app.stderr.on('data', (d) => { appLog += d; });
    try {
        let target = null;
        for (let i = 0; i < 60 && !target; i++) {
            await sleep(250);
            try {
                const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
                target = list.find((t) => t.type === 'page' && t.url.endsWith('index.html'));
            } catch (_) { }
        }
        if (!target) throw new Error('app window not found');
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
        let id = 0;
        const waiting = new Map();
        const consoleErrors = [];
        ws.onmessage = (m) => {
            const msg = JSON.parse(m.data);
            if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
            if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails.text + ' ' + JSON.stringify(msg.params.exceptionDetails.exception && msg.params.exceptionDetails.exception.description));
            if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
        };
        const cdp = (method, params = {}) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })); });
        const evaluate = async (expression) => {
            const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
            if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text + ' ' + (r.result.exceptionDetails.exception || {}).description);
            return r.result.result.value;
        };
        const shot = async (name) => {
            const r = await cdp('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(r.result.data, 'base64'));
        };
        await cdp('Runtime.enable');
        await cdp('Page.enable');
        await sleep(800);
        await shot('1-start');
        // Load the file the way a drop does (useFile is the page's handler), pick the component.
        await evaluate(`useFile(${JSON.stringify(file)})`);
        await evaluate(`document.querySelector('#componentSeg [data-value="${component}"]').click()`);
        await evaluate(`document.querySelector('#modeSeg [data-value="${opt('mode', 'standard')}"]').click()`);
        await sleep(300);
        await shot('2-file');
        const startedAt = Date.now();
        await evaluate(`document.getElementById('start').click()`);
        let sawProgress = false;
        let cancelled = false;
        for (;;) {
            await sleep(500);
            const s = await evaluate(`({ running: state.running, status: document.getElementById('statusText').textContent, eta: document.getElementById('statusEta').textContent, error: document.getElementById('error').textContent, result: document.getElementById('resultTitle').textContent, meta: document.getElementById('resultMeta').textContent })`);
            if (s.status.includes('%') && !sawProgress) { sawProgress = true; await shot('3-progress'); console.log('progress:', s.status, s.eta); }
            if (cancel && sawProgress && !cancelled) { cancelled = true; await evaluate(`document.getElementById('cancel').click()`); }
            if (!s.running) {
                await sleep(200);
                await shot('4-done');
                console.log(JSON.stringify({ seconds: (Date.now() - startedAt) / 1000, ...s, consoleErrors }, null, 2));
                break;
            }
            if (Date.now() - startedAt > 15 * 60 * 1000) throw new Error('timeout');
        }
        ws.close();
    } finally {
        app.kill();
        if (/error/i.test(appLog)) console.log('--- app log ---\n' + appLog.slice(-2000));
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
