// Launches the packaged app, runs one cached job, closes the window, checks the process exits.
const { spawn } = require('child_process');
const path = require('path');
const exe = path.resolve(process.argv[2]); const file = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const app = spawn(exe, ['--remote-debugging-port=9334'], { stdio: 'ignore' });
  let exited = null; app.on('exit', (c) => { exited = c; });
  let t; for (let i = 0; i < 60 && !t; i++) { await sleep(250); try { t = (await (await fetch('http://127.0.0.1:9334/json/list')).json()).find((x) => x.type === 'page'); } catch (_) {} }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let id = 0; const wait = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } };
  const ev = (expression) => new Promise((r) => { const n = ++id; wait.set(n, r); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
  console.log('connected'); await sleep(500);
  await ev(`useFile(${JSON.stringify(file)})`); await ev(`document.getElementById('start').click()`);
  // close while the job is starting (worker + model session alive)
  await sleep(3000);
  await ev('window.close()');
  const t0 = Date.now(); while (exited === null && Date.now() - t0 < 15000) await sleep(200);
  console.log(exited === null ? 'STILL RUNNING after 15 s' : `exited in ${Date.now() - t0} ms (code ${exited})`);
  if (exited === null) app.kill();
})();
