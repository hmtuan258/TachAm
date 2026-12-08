// Electron main process: window, file dialogs, and one separation job at a time in a worker thread.
const { app, BrowserWindow, dialog, ipcMain, shell, Menu, net } = require('electron');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { cpuCount, planThreads } = require('./core/threads');
const { probeMedia } = require('./core/probe');
const { resolveStemCacheDir, getStemCacheInfo, clearStemCache } = require('./core/stem-separation');
const { MODEL, findModel, downloadModel, importModel, friendlyModelError } = require('./core/model-store');
const { findPyTorchEnv, probePyTorchEnv, installPyTorchRuntime, friendlyPyTorchError } = require('./core/pytorch-store');

// Tests run the app against a throwaway profile and a local model server.
if (process.env.TACHAM_USER_DATA) app.setPath('userData', process.env.TACHAM_USER_DATA);

const MEDIA_EXTENSIONS = ['mp4', 'mkv', 'mov', 'avi', 'webm', 'flv', 'wmv', 'm4v', 'ts', 'mts', 'mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'aiff', 'aif'];

const resourceRoot = () => (app.isPackaged ? process.resourcesPath : __dirname);
const ffmpegPath = () => (app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe')
    : path.join(__dirname, 'resources', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
// The model is downloaded (or imported) into userData/models; a build that bundles it, or the
// dev checkout, has it in <resources>/models.
const userModelsDir = () => path.join(app.getPath('userData'), 'models');
const modelPath = () => findModel([userModelsDir(), path.join(resourceRoot(), 'models')]);
const modelsDir = () => { const found = modelPath(); return found ? path.dirname(found) : userModelsDir(); };
const userPyTorchDir = () => path.join(app.getPath('userData'), 'pytorch');
const pytorchConfigPath = () => path.join(userPyTorchDir(), 'config.json');
const readCustomPython = () => {
    try {
        return JSON.parse(fs.readFileSync(pytorchConfigPath(), 'utf8')).pythonPath || null;
    } catch (_) {
        return null;
    }
};
const writeCustomPython = (pythonPath) => {
    fs.mkdirSync(userPyTorchDir(), { recursive: true });
    fs.writeFileSync(pytorchConfigPath(), JSON.stringify({ pythonPath }), 'utf8');
};
const cacheDir = () => resolveStemCacheDir(app.getPath('temp'));

let win = null;
let job = null; // { id, worker, cancelled }
let nextJobId = 1;

function send(channel, payload) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
    Menu.setApplicationMenu(null);
    win = new BrowserWindow({
        width: 840,
        height: 880,
        minWidth: 540,
        minHeight: 640,
        title: 'Tách Âm',
        icon: path.join(__dirname, 'renderer', 'assets', 'icon.ico'),
        frame: false,
        backgroundColor: '#0c0e12',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    win.once('ready-to-show', () => win.show());
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    // Links never open inside the app.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    // Taskbar flash (window:flash) stops once the user comes back to the window.
    win.on('focus', () => win.flashFrame(false));
    win.on('closed', () => { win = null; });
}

// Blinks the taskbar button (e.g. a file finished) when the window is not in front.
ipcMain.handle('window:flash', () => {
    if (!win || win.isDestroyed() || win.isFocused()) return false;
    win.flashFrame(true);
    return true;
});
ipcMain.handle('window:minimize', () => { if (win) win.minimize(); });
ipcMain.handle('window:maximize', () => {
    if (!win) return false;
    if (win.isMaximized()) {
        win.unmaximize();
        return false;
    } else {
        win.maximize();
        return true;
    }
});
ipcMain.handle('window:close', () => { if (win) win.close(); });
ipcMain.handle('window:isMaximized', () => Boolean(win && win.isMaximized()));

ipcMain.handle('app:info', () => {
    const models = { demucs: !!modelPath() };
    return {
        version: app.getVersion(),
        cpus: cpuCount(),
        threadsCpu: planThreads({ gpu: false }),
        threadsGpu: planThreads({ gpu: true }),
        gpuSupported: process.platform === 'win32',
        ffmpegOk: fs.existsSync(ffmpegPath()),
        modelDownloadSize: MODEL.downloadSize,
        modelSize: MODEL.size,
        models,
        pytorch: findPyTorchEnv({ pytorchDir: userPyTorchDir(), customPythonPath: readCustomPython() }),
        cache: getStemCacheInfo(cacheDir()),
    };
});

ipcMain.handle('dialog:pickFile', async () => {
    const result = await dialog.showOpenDialog(win, {
        title: 'Chọn video hoặc audio',
        properties: ['openFile'],
        filters: [
            { name: 'Video / Audio', extensions: MEDIA_EXTENSIONS },
            { name: 'Tất cả file', extensions: ['*'] },
        ],
    });
    return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('dialog:pickFiles', async () => {
    const result = await dialog.showOpenDialog(win, {
        title: 'Chọn một hoặc nhiều video / audio',
        properties: ['openFile', 'multiSelections'],
        filters: [
            { name: 'Video / Audio', extensions: MEDIA_EXTENSIONS },
            { name: 'Tất cả file', extensions: ['*'] },
        ],
    });
    return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('dialog:pickFolder', async (_event, current) => {
    const result = await dialog.showOpenDialog(win, {
        title: 'Chọn thư mục lưu kết quả',
        defaultPath: current || undefined,
        properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('file:probe', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !fs.existsSync(filePath)) return { ok: false, error: 'Không tìm thấy file.' };
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, error: 'Đây không phải là file.' };
    try {
        const info = await probeMedia(ffmpegPath(), filePath);
        if (!info.hasAudio) return { ok: false, error: 'File này không có âm thanh.' };
        return { ok: true, path: filePath, name: path.basename(filePath), dir: path.dirname(filePath), size: stat.size, ...info };
    } catch (error) {
        return { ok: false, error: `Không đọc được file (${error.message}).` };
    }
});

ipcMain.handle('job:start', (_event, params) => {
    if (job) return { ok: false, error: 'Đang có một lần tách chạy.' };
    const id = nextJobId++;
    const worker = new Worker(path.join(__dirname, 'core', 'job-worker.js'), {
        workerData: {
            inputPath: String(params.inputPath),
            component: params.component,
            components: Array.isArray(params.components) ? params.components : undefined,
            merge: !!params.merge,
            mode: params.mode,
            format: params.format,
            outputDir: params.outputDir || null,
            useGpu: !!params.useGpu,
            gpuLoad: params.gpuLoad || 'max',
            runtime: params.runtime === 'pytorch' ? 'pytorch' : 'onnx',
            pythonPath: params.pythonPath || findPyTorchEnv({ pytorchDir: userPyTorchDir(), customPythonPath: readCustomPython() }).pythonPath,
            ffmpegPath: ffmpegPath(),
            modelsDir: modelsDir(),
            cacheDir: cacheDir(),
        },
    });
    let resolveDone;
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    job = { id, worker, cancelled: false, finished: false, donePromise };
    const finish = (payload) => {
        if (!job || job.id !== id || job.finished) return;
        job.finished = true;
        job = null;
        send('job:event', { id, ...payload });
        resolveDone();
    };
    worker.on('message', (message) => {
        if (message.type === 'done') finish({ type: 'done', result: message.result });
        else if (message.type === 'error') finish({ type: 'error', error: message.error, cancelled: message.cancelled || (job && job.cancelled) });
        else send('job:event', { id, ...message });
    });
    worker.on('error', (error) => finish({ type: 'error', error: String(error.message || error), cancelled: false }));
    worker.on('exit', (code) => finish({ type: 'error', error: `Tiến trình tách dừng bất thường (mã ${code}).`, cancelled: job ? job.cancelled : false }));
    return { ok: true, id };
});

ipcMain.handle('job:cancel', async () => {
    if (!job) return false;
    const current = job;
    current.cancelled = true;
    current.worker.postMessage('cancel');
    // Wait for the worker to hit checkpoint() and release ONNX Runtime cleanly;
    // calling worker.terminate() during native C++ inference crashes Electron.
    await current.donePromise;
    return true;
});

ipcMain.handle('shell:showItem', (_event, filePath) => {
    if (typeof filePath === 'string' && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
});
ipcMain.handle('shell:openFolder', (_event, dirPath) => {
    if (typeof dirPath === 'string' && fs.existsSync(dirPath)) return shell.openPath(dirPath);
    return 'not found';
});
ipcMain.handle('cache:clear', () => clearStemCache(cacheDir()));

// ---- model (first run) ----
let modelDownload = null; // AbortController while downloading
ipcMain.handle('model:download', async () => {
    if (modelDownload) return { ok: false, error: 'Đang tải model.' };
    modelDownload = new AbortController();
    const startedAt = Date.now();
    try {
        const file = await downloadModel({
            destDir: userModelsDir(),
            urls: process.env.TACHAM_MODEL_URL ? [process.env.TACHAM_MODEL_URL] : undefined,
            fetchImpl: (url, init) => net.fetch(url, init), // system proxy settings apply
            signal: modelDownload.signal,
            onProgress: (received, total) => send('model:progress', { received, total, seconds: (Date.now() - startedAt) / 1000 }),
            log: (message) => console.log(message),
        });
        return { ok: true, path: file };
    } catch (error) {
        return { ok: false, error: friendlyModelError(error), cancelled: modelDownload.signal.aborted };
    } finally {
        modelDownload = null;
    }
});
ipcMain.handle('model:cancel', () => {
    if (modelDownload) modelDownload.abort();
});
ipcMain.handle('model:import', async () => {
    const result = await dialog.showOpenDialog(win, {
        title: 'Chọn file model demucs-dnr-v1.onnx',
        properties: ['openFile'],
        filters: [{ name: 'Model Tách Âm', extensions: ['onnx', 'gz'] }],
    });
    if (result.canceled) return { ok: false, canceled: true };
    try {
        return { ok: true, path: await importModel({ sourcePath: result.filePaths[0], destDir: userModelsDir() }) };
    } catch (error) {
        return { ok: false, error: friendlyModelError(error) };
    }
});

// ---- PyTorch CUDA runtime (on-demand download, not bundled in installer) ----
let pytorchInstall = null;
ipcMain.handle('pytorch:install', async () => {
    if (pytorchInstall) return { ok: false, error: 'Đang cài đặt PyTorch CUDA.' };
    pytorchInstall = new AbortController();
    try {
        const status = await installPyTorchRuntime({
            pytorchDir: userPyTorchDir(),
            customPythonPath: readCustomPython(),
            fetchImpl: (url, init) => net.fetch(url, init),
            signal: pytorchInstall.signal,
            onProgress: (p) => send('pytorch:progress', p),
        });
        return { ok: true, status };
    } catch (error) {
        return { ok: false, error: friendlyPyTorchError(error), cancelled: pytorchInstall.signal.aborted };
    } finally {
        pytorchInstall = null;
    }
});
ipcMain.handle('pytorch:cancel', () => {
    if (pytorchInstall) pytorchInstall.abort();
});
ipcMain.handle('pytorch:pickPython', async () => {
    const result = await dialog.showOpenDialog(win, {
        title: 'Chọn python.exe đã cài PyTorch CUDA',
        properties: ['openFile'],
        filters: [{ name: 'Python Executable', extensions: ['exe'] }],
    });
    if (result.canceled) return { ok: false, canceled: true };
    const status = probePyTorchEnv(result.filePaths[0]);
    if (status.ok || status.hasTorchCuda) writeCustomPython(status.pythonPath);
    return status;
});

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
    if (modelDownload) modelDownload.abort();
    if (pytorchInstall) pytorchInstall.abort();
    if (job) {
        try { job.worker.postMessage('cancel'); } catch (_) { }
        job.worker.terminate().catch(() => {});
    }
    app.quit();
});
