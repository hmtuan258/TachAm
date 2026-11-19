// Electron main process: window, file dialogs, and one separation job at a time in a worker thread.
const { app, BrowserWindow, dialog, ipcMain, shell, Menu } = require('electron');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { cpuCount, planThreads } = require('./core/threads');
const { probeMedia } = require('./core/probe');
const { resolveStemCacheDir, getStemCacheInfo, clearStemCache, STEM_ENGINE_DEFS } = require('./core/stem-separation');

const MEDIA_EXTENSIONS = ['mp4', 'mkv', 'mov', 'avi', 'webm', 'flv', 'wmv', 'm4v', 'ts', 'mts', 'mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'aiff', 'aif'];

const resourceRoot = () => (app.isPackaged ? process.resourcesPath : __dirname);
const ffmpegPath = () => (app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe')
    : path.join(__dirname, 'resources', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'));
const modelsDir = () => path.join(resourceRoot(), 'models');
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
        width: 760,
        height: 840,
        minWidth: 520,
        minHeight: 640,
        title: 'Tách Âm',
        backgroundColor: '#16181d',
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
    win.on('closed', () => { win = null; });
}

ipcMain.handle('app:info', () => {
    const models = { demucs: fs.existsSync(path.join(modelsDir(), STEM_ENGINE_DEFS.demucs.modelFileName)) };
    return {
        version: app.getVersion(),
        cpus: cpuCount(),
        threadsCpu: planThreads({ gpu: false }),
        threadsGpu: planThreads({ gpu: true }),
        gpuSupported: process.platform === 'win32',
        ffmpegOk: fs.existsSync(ffmpegPath()),
        models,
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
            mode: params.mode,
            format: params.format,
            outputDir: params.outputDir || null,
            useGpu: !!params.useGpu,
            ffmpegPath: ffmpegPath(),
            modelsDir: modelsDir(),
            cacheDir: cacheDir(),
        },
    });
    job = { id, worker, cancelled: false, finished: false };
    const finish = (payload) => {
        if (!job || job.id !== id || job.finished) return;
        job.finished = true;
        job = null;
        send('job:event', { id, ...payload });
        worker.terminate().catch(() => {});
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

ipcMain.handle('job:cancel', () => {
    if (!job) return false;
    const current = job;
    current.cancelled = true;
    current.worker.postMessage('cancel');
    // The model call in progress cannot be interrupted; stop the worker if it does not wind down.
    setTimeout(() => {
        if (job === current && !current.finished) {
            current.finished = true;
            job = null;
            send('job:event', { id: current.id, type: 'error', error: 'Đã huỷ.', cancelled: true });
            current.worker.terminate().catch(() => {});
        }
    }, 4000);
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

app.whenReady().then(createWindow);
app.on('window-all-closed', () => {
    if (job) {
        try { job.worker.postMessage('cancel'); } catch (_) { }
        job.worker.terminate().catch(() => {});
    }
    app.quit();
});
