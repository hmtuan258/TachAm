const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { defaultPythonPath, probePyTorchEnv, findPyTorchEnv, friendlyPyTorchError, CANCELLED } = require('../core/pytorch-store');
const { createPyTorchDnrRunner, createByteQueue, workerScriptPath } = require('../core/pytorch-runner');

test('pytorch-store: missing python path reports not installed cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tacham-pt-'));
    try {
        assert.equal(defaultPythonPath(dir), path.join(dir, 'python', 'python.exe'));
        const res = findPyTorchEnv({ pytorchDir: dir });
        assert.equal(res.ok, false);
        assert.equal(res.cudaAvailable, false);
        assert.match(res.error, /Chưa cài đặt PyTorch CUDA/);
        assert.equal(probePyTorchEnv(path.join(dir, 'missing.exe')).ok, false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('pytorch-store: friendly Vietnamese error messages', () => {
    assert.equal(friendlyPyTorchError(new Error(CANCELLED)), 'Đã huỷ cài đặt PyTorch CUDA.');
    assert.match(friendlyPyTorchError(new Error('ENOTFOUND download.pytorch.org')), /Không kết nối được/);
    assert.match(friendlyPyTorchError(new Error('ENOSPC: no space left')), /4 GB/);
});

test('pytorch-runner: rejects clearly when pythonPath is missing', async () => {
    await assert.rejects(() => createPyTorchDnrRunner('m.onnx', {}), /Chưa cài đặt PyTorch CUDA/);
});

test('pytorch-runner: worker script resolves to app.asar.unpacked in a packaged build', () => {
    const expected = /resources[\\/]app\.asar\.unpacked[\\/]core[\\/]pytorch-worker\.py$/;
    const win = workerScriptPath('C:\\Users\\A\\AppData\\Local\\Programs\\TachAm\\resources\\app.asar\\core');
    assert.match(win, expected);
    assert.doesNotMatch(win, /app\.asar[\\/]/);
    const posix = workerScriptPath('/opt/TachAm/resources/app.asar/core');
    assert.match(posix, expected);
    // Dev checkout: unchanged, and the file exists.
    assert.ok(fs.existsSync(workerScriptPath()));
});

test('pytorch-runner: byte queue reassembles replies split across chunks', () => {
    const q = createByteQueue();
    const src = Buffer.from(Array.from({ length: 300 }, (_, i) => i & 255));
    for (let i = 0; i < 300; i += 7) q.push(src.subarray(i, i + 7));
    assert.equal(q.length, 300);
    assert.ok(q.take(5).equals(src.subarray(0, 5)));
    assert.equal(q.peekUInt32LE(0), src.readUInt32LE(5));
    assert.ok(q.take(290).equals(src.subarray(5, 295)));
    assert.equal(q.length, 5);
});
