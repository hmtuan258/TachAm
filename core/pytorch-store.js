// On-demand PyTorch CUDA runtime manager (never bundled in the installer).
// Downloads a portable Python + PyTorch CUDA environment into userData/pytorch, or uses a user-selected python.exe.
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const PYTHON_EMBED_URL = 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip';
const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py';
const PYTORCH_INDEX_URL = 'https://download.pytorch.org/whl/cu124';
const ORT_GPU_SPEC = 'onnxruntime-gpu>=1.20.0,<1.24.0';
const CANCELLED = 'PyTorch installation cancelled.';

function defaultPythonPath(pytorchDir) {
    return path.join(pytorchDir, 'python', 'python.exe');
}

/**
 * Probes a python.exe to verify `torch` and CUDA availability.
 * @returns {{ ok: boolean, pythonPath: string | null, cudaAvailable: boolean, gpuName: string | null, error?: string }}
 */
function probePyTorchEnv(pythonPath) {
    if (!pythonPath || !fs.existsSync(pythonPath)) {
        return { ok: false, pythonPath: null, cudaAvailable: false, hasTorchCuda: false, gpuName: null, error: 'Chưa cài đặt PyTorch CUDA.' };
    }
    try {
        const script = [
            'import json, importlib.util, os, torch',
            'cuda = bool(torch.cuda.is_available())',
            'name = torch.cuda.get_device_name(0) if cuda else None',
            'has_np = importlib.util.find_spec("numpy") is not None',
            'ort_ok = False',
            'try:',
            '    lib = os.path.join(os.path.dirname(torch.__file__), "lib")',
            '    if os.path.isdir(lib): os.environ["PATH"] = lib + os.pathsep + os.environ.get("PATH", "")',
            '    import onnxruntime as ort',
            '    ort_ok = "CUDAExecutionProvider" in ort.get_available_providers() and tuple(int(x) for x in ort.__version__.split(".")[:2]) < (1, 24)',
            'except Exception:',
            '    ort_ok = False',
            'print(json.dumps({"cuda": cuda, "gpu": name, "has_ort": ort_ok, "has_np": has_np}))',
        ].join('\n');
        const out = execFileSync(pythonPath, ['-c', script], { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim();
        const parsed = JSON.parse(out.split('\n').pop() || '{}');
        const cuda = Boolean(parsed.cuda);
        const depsOk = Boolean(parsed.has_ort && parsed.has_np);
        let error = null;
        if (!cuda) error = 'PyTorch đã cài nhưng không tìm thấy GPU NVIDIA CUDA.';
        else if (!depsOk) error = 'Thiếu onnxruntime-gpu / numpy trong môi trường Python này.';
        return {
            ok: cuda && depsOk,
            hasTorchCuda: cuda,
            pythonPath,
            cudaAvailable: cuda,
            gpuName: parsed.gpu || null,
            error,
        };
    } catch (error) {
        return {
            ok: false,
            hasTorchCuda: false,
            pythonPath,
            cudaAvailable: false,
            gpuName: null,
            error: `Không kiểm tra được PyTorch (${String((error && error.message) || error).split('\n')[0]}).`,
        };
    }
}

function findPyTorchEnv({ pytorchDir, customPythonPath = null }) {
    const candidates = [customPythonPath, defaultPythonPath(pytorchDir)].filter(Boolean);
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return probePyTorchEnv(candidate);
        }
    }
    return { ok: false, hasTorchCuda: false, pythonPath: null, cudaAvailable: false, gpuName: null, error: 'Chưa cài đặt PyTorch CUDA.' };
}

async function downloadToFile(url, destPath, { fetchImpl = fetch, signal, onProgress } = {}) {
    const response = await fetchImpl(url, { signal, redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    const body = Readable.fromWeb(response.body);
    if (onProgress) {
        body.on('data', (chunk) => {
            received += chunk.length;
            onProgress(received, total);
        });
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const partPath = `${destPath}.part`;
    try {
        await (signal ? pipeline(body, fs.createWriteStream(partPath), { signal }) : pipeline(body, fs.createWriteStream(partPath)));
        fs.renameSync(partPath, destPath);
    } finally {
        try { fs.rmSync(partPath, { force: true }); } catch (_) {}
    }
}

function runProcess(cmd, args, { signal, onLine } = {}) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
            reject(new Error(CANCELLED));
            return;
        }
        const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        const onAbort = () => {
            try { child.kill(); } catch (_) {}
            reject(new Error(CANCELLED));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        const handleData = (chunk, isErr) => {
            const text = chunk.toString();
            if (isErr) stderr += text;
            if (onLine) {
                text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach(onLine);
            }
        };
        child.stdout.on('data', (c) => handleData(c, false));
        child.stderr.on('data', (c) => handleData(c, true));
        child.on('error', (err) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            reject(err);
        });
        child.on('close', (code) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (signal && signal.aborted) reject(new Error(CANCELLED));
            else if (code === 0) resolve();
            else reject(new Error(`${path.basename(cmd)} exited (${code}): ${stderr.trim().split('\n').slice(-1)[0] || ''}`));
        });
    });
}

function ensureEmbedPth(pyDir) {
    const pthFile = path.join(pyDir, 'python311._pth');
    if (!fs.existsSync(pthFile)) return;
    let pth = fs.readFileSync(pthFile, 'utf8').replace(/^\s*#\s*import site/m, 'import site');
    if (!/^Lib[\\/]site-packages$/m.test(pth)) {
        pth = `Lib\\site-packages\n${pth}`;
    }
    if (!/^import site$/m.test(pth)) {
        pth = `${pth.trimEnd()}\nimport site\n`;
    }
    fs.writeFileSync(pthFile, pth, 'utf8');
}

function hasWorkingPip(pythonExe) {
    try {
        execFileSync(pythonExe, ['-m', 'pip', '--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Downloads portable Python 3.11 + PyTorch CUDA + onnxruntime-gpu into `pytorchDir`.
 */
async function installPyTorchRuntime({ pytorchDir, customPythonPath = null, signal, onProgress = () => {}, fetchImpl = fetch }) {
    if (customPythonPath && fs.existsSync(customPythonPath)) {
        const existing = probePyTorchEnv(customPythonPath);
        if (existing.hasTorchCuda && !existing.ok) {
            onProgress({ percent: 40, text: 'Đang cài đặt onnxruntime-gpu (CUDA 12) & numpy…' });
            await runProcess(customPythonPath, ['-m', 'pip', 'install', '--no-cache-dir', '--no-warn-script-location', '--force-reinstall', ORT_GPU_SPEC, 'numpy'], { signal });
            onProgress({ percent: 95, text: 'Đang kiểm tra GPU NVIDIA CUDA…' });
            const verified = probePyTorchEnv(customPythonPath);
            if (!verified.ok) throw new Error(verified.error || 'Không kích hoạt được PyTorch CUDA.');
            onProgress({ percent: 100, text: `Sẵn sàng: ${verified.gpuName || 'NVIDIA CUDA'}` });
            return verified;
        }
    }

    const pyDir = path.join(pytorchDir, 'python');
    const pythonExe = path.join(pyDir, 'python.exe');
    const zipPath = path.join(pytorchDir, 'python-embed.zip');
    const getPipPath = path.join(pytorchDir, 'get-pip.py');

    fs.mkdirSync(pyDir, { recursive: true });

    if (!fs.existsSync(pythonExe)) {
        onProgress({ percent: 5, text: 'Đang tải Python 3.11 portable…' });
        await downloadToFile(PYTHON_EMBED_URL, zipPath, {
            fetchImpl,
            signal,
            onProgress: (rec, tot) => {
                const p = tot ? 5 + Math.round((rec / tot) * 10) : 10;
                onProgress({ percent: p, text: 'Đang tải Python 3.11 portable…' });
            },
        });
        onProgress({ percent: 16, text: 'Đang giải nén Python…' });
        await runProcess('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${pyDir.replace(/'/g, "''")}' -Force`], { signal });
        try { fs.rmSync(zipPath, { force: true }); } catch (_) {}
    }

    ensureEmbedPth(pyDir);

    if (!hasWorkingPip(pythonExe)) {
        onProgress({ percent: 20, text: 'Đang cài đặt pip…' });
        await downloadToFile(GET_PIP_URL, getPipPath, { fetchImpl, signal });
        await runProcess(pythonExe, [getPipPath, '--no-warn-script-location'], { signal });
        try { fs.rmSync(getPipPath, { force: true }); } catch (_) {}
    }

    onProgress({ percent: 30, text: 'Đang tải & cài PyTorch CUDA (~2.5 GB, vui lòng chờ)…' });
    let pipStep = 30;
    await runProcess(pythonExe, ['-m', 'pip', 'install', '--no-cache-dir', '--no-warn-script-location', 'torch', '--index-url', PYTORCH_INDEX_URL], {
        signal,
        onLine: (line) => {
            if (/Downloading|Collecting|Installing/i.test(line)) {
                pipStep = Math.min(82, pipStep + 2);
                onProgress({ percent: pipStep, text: `PyTorch CUDA: ${line.slice(0, 72)}` });
            }
        },
    });

    onProgress({ percent: 85, text: 'Đang cài onnxruntime-gpu (CUDA 12) & numpy…' });
    await runProcess(pythonExe, ['-m', 'pip', 'install', '--no-cache-dir', '--no-warn-script-location', ORT_GPU_SPEC, 'numpy'], { signal });

    onProgress({ percent: 96, text: 'Đang kiểm tra GPU NVIDIA CUDA…' });
    const status = probePyTorchEnv(pythonExe);
    if (!status.ok) {
        throw new Error(status.error || 'Không kích hoạt được PyTorch CUDA.');
    }
    onProgress({ percent: 100, text: `Sẵn sàng: ${status.gpuName || 'NVIDIA CUDA'}` });
    return status;
}

function friendlyPyTorchError(error) {
    const msg = String((error && error.message) || error || '');
    if (msg.includes(CANCELLED)) return 'Đã huỷ cài đặt PyTorch CUDA.';
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(msg)) {
        return 'Không kết nối được máy chủ tải PyTorch. Kiểm tra mạng rồi thử lại.';
    }
    if (/ENOSPC/i.test(msg)) return 'Ổ đĩa không đủ dung lượng (cần tối thiểu ~4 GB trống cho PyTorch CUDA).';
    return msg;
}

module.exports = {
    CANCELLED,
    defaultPythonPath,
    probePyTorchEnv,
    findPyTorchEnv,
    installPyTorchRuntime,
    friendlyPyTorchError,
};
