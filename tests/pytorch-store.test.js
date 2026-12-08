const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { defaultPythonPath, probePyTorchEnv, findPyTorchEnv, friendlyPyTorchError, CANCELLED } = require('../core/pytorch-store');
const { createPyTorchDnrRunner } = require('../core/pytorch-runner');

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
